import Foundation
import AppKit
import ApplicationServices
import QuartzCore

func shouldPreferTargetedPointer(
    canTargetedPointer: Bool,
    explicitCoords: Bool,
    isNativeAppKitButton: Bool,
    targetInWebArea: Bool,
    targetInWebMenu: Bool = false,
    targetRole: String?,
    advertisedPress: Bool,
    appIsActive: Bool,
    hasSemanticTarget: Bool
) -> Bool {
    guard canTargetedPointer else { return false }
    // Web / Electron dropdown triggers & menu items (Radix UI, Headless UI, shadcn, ChatGPT/Codex)
    // inside AXWebArea often bind pointerdown/pointerup and ignore synthetic DOM click (Web AXPress).
    if targetInWebArea, targetInWebMenu || (targetRole.map {
       [kAXPopUpButtonRole, kAXComboBoxRole, kAXMenuButtonRole, kAXMenuItemRole].contains($0)
    } == true) {
        return true
    }
    // Clickable web controls that omit AXPress rely on real pointer events when SkyLight is available.
    if targetInWebArea && !advertisedPress {
        return true
    }
    // Explicit window-local coordinates (no elementRef): honor pointer intent in both foreground
    // and background whenever the target is inside a webview, not a native AppKit button, or raw.
    if explicitCoords && (targetInWebArea || !isNativeAppKitButton || !hasSemanticTarget) {
        return true
    }
    // Editable text/combo fields clicked to move focus or caret.
    if let role = targetRole, [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role),
       (appIsActive || !advertisedPress) {
        return true
    }
    return false
}

extension NativeEngine {
    func validatedSnapshot(_ p:[String:Any],generation:UInt64) throws -> (SnapshotRecord,WindowTarget,ElementRecord?) {
        try state.check(generation)
        let bundle=try str(p,"bundleId",max:255);try safeBundle(bundle, mode: permissionMode)
        var snapshot=try cache.get(str(p,"snapshotId",max:128),bundle:bundle,generation:generation)
        snapshot.deniedOrigins=Array(Set(snapshot.deniedOrigins + (try deniedOrigins(p))))
        let element:ElementRecord?
        if let ref=p["elementRef"] as? String {
            guard let found=snapshot.elements[ref] else { throw NativeError("stale_element","Element ref does not belong to this snapshot") }; element=found
        } else { element=nil }
        return (snapshot,try revalidate(snapshot,element:element),element)
    }
    // A full-display Dock surface can contain transparent regions. Inspect only the
    // hit's PID before querying a window, and never request its title or content.
    private func hitMatchesWindow(_ point: CGPoint, _ window: AXUIElement, _ pid: pid_t) -> Bool {
        let system = AXUIElementCreateSystemWide()
        var element: AXUIElement?, owner: pid_t = 0, hitWindow: CFTypeRef?
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element) == .success,
              let element, AXUIElementGetPid(element, &owner) == .success, owner == pid else { return false }
        if CFEqual(element, window) { return true }
        AXUIElementSetMessagingTimeout(element, 0.10)
        guard AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &hitWindow) == .success,
              let hitWindow else { return false }
        return CFEqual(hitWindow, window)
    }
    @discardableResult
    private func presentCursor(point:CGPoint,phase:String,actionID:UUID,snapshot:SnapshotRecord,generation:UInt64,awaitVisual:Bool=false,animated:Bool=true) throws -> [String:Any] {
        let ticket=awaitVisual ? CursorArrivalTicket():nil
        let began=CACurrentMediaTime()
        DispatchQueue.main.async { [weak self] in
            if let ticket,!ticket.begin(){return}
            guard let self,let overlay=self.overlay else {ticket?.finish("not-visible");return}
            // This is a bounded visual lease, independent of the observation's
            // input TTL. The worker still revalidates the actual input target.
            let visibleUntil=millis()+45000
            overlay.show(point:point,state:phase,actionID:actionID,pid:snapshot.pid,bundle:snapshot.bundle,processStart:snapshot.processStart,windowID:snapshot.windowID,frame:snapshot.frame,hitBelongsToWindow:{ [weak self] at in self?.hitMatchesWindow(at, snapshot.window, snapshot.pid) ?? false },stillAllowed:{ [weak self] in
                guard let self else {return false}
                guard ticket?.isCancelled != true else {return false}
                guard millis()<=visibleUntil else {return false}
                do {try self.state.check(generation);return true} catch {return false}
            },animated:animated)
            if let ticket {overlay.awaitArrival(actionID:actionID,point:point,ticket:ticket)}
        }
        guard let ticket else{return ["status":"not-needed","waitMs":0]}
        // Wait on the serial operation worker, not the AppKit/render thread.
        // A blocked render is never allowed to slide into place after input:
        // cancel any queued presentation and hide an already-started one.
        let deadline=DispatchTime.now() + .milliseconds(540)
        do {
            while !ticket.wait(until:min(deadline,DispatchTime.now() + .milliseconds(6))) {
                try state.check(generation)
                if DispatchTime.now()>=deadline {
                    if ticket.cancel(){DispatchQueue.main.sync{self.overlay?.cancelArrival(actionID:actionID)}}
                    break
                }
            }
            try state.check(generation)
        }catch{
            if ticket.cancel(){DispatchQueue.main.async{[weak self] in self?.overlay?.cancelArrival(actionID:actionID)}}
            throw error
        }
        return ["status":ticket.result ?? "timed-out-hidden","waitMs":Int((CACurrentMediaTime()-began)*1000)]
    }
    func perform(_ p:[String:Any],generation:UInt64) throws -> [String:Any] {
        let (s,t,e)=try validatedSnapshot(p,generation:generation)
        let action=try str(p,"action",max:32)
        let mode=p["mode"] as? String ?? "preserve"
        guard mode=="auto" || mode=="preserve" || mode=="foreground" else { throw NativeError("invalid_params","Unknown input mode") }
        guard !s.secure else { throw NativeError("secure_content","Windows containing secure controls cannot be controlled") }
        if e == nil || mode=="foreground" {
            guard s.complete else {throw NativeError("incomplete_observation","Raw or foreground input requires complete secure-field inspection")}
            try assertCaptureSafety(s)
        }
        // One action consumes its observation even on a delivery/verification failure.
        rawFocus=e?.element;defer {rawFocus=nil;state.endRawInput(generation)}
        cache.consume(s.id)
        var route="accessibility";var verified=false;var verification="Post-action state is returned; application effect must be reviewed."
        let at:CGPoint = try actionPoint(p,action:action,snapshot:s,element:e)
        // The host supplies the current appearance preference with each
        // action, so a settings event cannot leave the next action on an old
        // motion mode. This changes no input authority.
        if let reduced=p["cursorReducedMotion"] as? Bool,reduced != cursorReducedMotion {
            try state.check(generation)
            try DispatchQueue.main.sync {try self.overlay?.updateReducedMotion(reduced)}
            cursorReducedMotion=reduced
        }
        let cursorActionID=UUID()
        defer { DispatchQueue.main.async { [weak self] in self?.overlay?.settle(actionID:cursorActionID) } }
        let existingPoint:CGPoint? = Thread.isMainThread
            ? self.overlay?.currentPoint(forWindow: s.windowID)
            : DispatchQueue.main.sync { self.overlay?.currentPoint(forWindow: s.windowID) }
        let alreadyAtTarget=existingPoint.map { hypot($0.x - at.x, $0.y - at.y) <= 1.0 } ?? false
        let awaitVisual=cursorMotionEnabled && action != "wait" && action != "press" && (!alreadyAtTarget || action == "click")
        let animated=cursorMotionEnabled && action != "press" && !alreadyAtTarget
        let arrival=try presentCursor(point:at,phase:["type","setValue","selectText"].contains(action) ? "typing" : action == "wait" ? "waiting" : action == "click" ? "click" : "moving",actionID:cursorActionID,snapshot:s,generation:generation,awaitVisual:awaitVisual,animated:animated)
        if awaitVisual {_ = try revalidate(s,element:e)}
        let dispatchStart=state.dispatchCount
        do {
        switch action {
        case "wait":
            let amount=try boundedInt(p["amount"],250,0,2000)
            let until=Date().addingTimeInterval(Double(amount)/1000)
            while Date()<until { try state.check(generation);Thread.sleep(forTimeInterval:0.02) }
            route="wait"; verified=true;verification="Bounded wait completed without cancellation."
        case "setValue":
            guard let e else { throw NativeError("invalid_params","setValue requires an elementRef") }
            let text=try textParam(p,preferred:"value",allowEmpty:true)
            try setAXValue(s,e,text,generation:generation)
            verified=waitForAXValueMatch(e.element,expected:text,generation:generation,isWeb:isInsideWebArea(e.element))
            verification=verified ? "AXValue read-back matched the requested value." : "AX accepted the value but read-back did not confirm it."
        case "selectText":
            guard let e else { throw NativeError("invalid_params","selectText requires an elementRef") }
            try selectText(s,e,p,generation:generation)
            verified=true;verification="AXSelectedTextRange read-back matched the unique requested range."
        case "type":
            let text=try textParam(p,preferred:"text",allowEmpty:true)
            let isShortWebTextField:Bool = {
                guard let e, mode == "preserve", !text.isEmpty, text.count <= 64,
                      axString(e.element,kAXRoleAttribute) == kAXTextFieldRole,
                      privateInput.available && privateInput.enabled && CGPreflightListenEventAccess() else { return false }
                var cur:AXUIElement? = e.element
                for _ in 0..<24 {
                    guard let c = cur else { break }
                    if axString(c,kAXRoleAttribute) == "AXWebArea" { return true }
                    if let par = ax(c,kAXParentAttribute), CFGetTypeID(par) == AXUIElementGetTypeID() { cur = (par as! AXUIElement) } else { break }
                }
                return false
            }()
            if isShortWebTextField, let e {
                _=try revalidate(s,element:e)
                var focusSettable = DarwinBoolean(false)
                if AXUIElementIsAttributeSettable(e.element,kAXFocusedAttribute as CFString,&focusSettable) == .success, focusSettable.boolValue {
                    _ = AXUIElementSetAttributeValue(e.element,kAXFocusedAttribute as CFString,kCFBooleanTrue)
                }
                rawFocus = e.element
                try targetedUnicode(text,snapshot:s,target:t,generation:generation);route="targeted-unicode"
            } else if let e, axString(e.element,kAXRoleAttribute)==kAXTextFieldRole || axString(e.element,kAXRoleAttribute)==kAXTextAreaRole {
                var settable=DarwinBoolean(false)
                let selection=ax(e.element,kAXSelectedTextRangeAttribute)
                if AXUIElementIsAttributeSettable(e.element,kAXSelectedTextAttribute as CFString,&settable) == .success,settable.boolValue,selection != nil {
                    _=try revalidate(s,element:e)
                    try state.dispatch(generation) {
                        guard AXUIElementSetAttributeValue(e.element,kAXSelectedTextAttribute as CFString,text as CFString) == .success else { throw NativeError("delivery_failed","AX selected-text edit was rejected; no keyboard retry performed") }
                    }
                    verification="AX selected-text edit accepted; inspect fresh state to verify the resulting document."
                } else if let value=axString(e.element,kAXValueAttribute,limit:65536),
                          let range=ax(e.element,kAXSelectedTextRangeAttribute),
                          CFGetTypeID(range)==AXValueGetTypeID(),
                          AXUIElementIsAttributeSettable(e.element,kAXValueAttribute as CFString,&settable) == .success, settable.boolValue {
                    var selected=CFRange()
                    let original=value as NSString
                    guard original.length<65536,AXValueGetValue(range as! AXValue,.cfRange,&selected),selected.location>=0,selected.length>=0,
                          selected.location<=original.length,selected.length<=original.length-selected.location else {throw NativeError("selection_unavailable","Cannot locate the selected range; use setValue only for intended whole-field replacement")}
                    let replacement=original.replacingCharacters(in:NSRange(location:selected.location,length:selected.length),with:text)
                    try setAXValue(s,e,replacement,generation:generation)
                    verified=axString(e.element,kAXValueAttribute,limit:65536)==replacement
                    verification="Background AX field value checked after replacing its selected range."
                } else {
                    if mode != "preserve" {try prepareKeyboard(s,t,p,generation:generation);try typeUnicode(text,snapshot:s,target:t,generation:generation);route="app-unicode"}
                    else {try targetedUnicode(text,snapshot:s,target:t,generation:generation);route="targeted-unicode"}
                }
            } else {
                if mode != "preserve" {try prepareKeyboard(s,t,p,generation:generation);try typeUnicode(text,snapshot:s,target:t,generation:generation);route="app-unicode"}
                else {
                    if let e {
                        _=try revalidate(s,element:e)
                        var focusSettable = DarwinBoolean(false)
                        if AXUIElementIsAttributeSettable(e.element,kAXFocusedAttribute as CFString,&focusSettable) == .success, focusSettable.boolValue {
                            _ = AXUIElementSetAttributeValue(e.element,kAXFocusedAttribute as CFString,kCFBooleanTrue)
                        }
                        rawFocus = e.element
                    }
                    try targetedUnicode(text,snapshot:s,target:t,generation:generation);route="targeted-unicode"
                }
            }
        case "click":
            let count=try boundedInt(p["count"],1,1,2);let button=p["button"] as? String ?? "left"
            guard ["left","right"].contains(button) else { throw NativeError("invalid_params","Only left and right clicks are supported") }
            // Keep pointer-free AXPress for native AppKit buttons and standard web buttons that
            // advertise AXPress, while routing Electron/Web menu triggers & items (Radix UI /
            // Headless UI pointerdown triggers), non-AXPress web nodes, and explicit coordinate
            // clicks through validated SkyLight window-targeted pointer events in the background.
            let semanticTarget = try semanticClickTarget(s,e,point:at)
            let targetElement = e?.element ?? semanticTarget
            let targetRole = e?.role ?? semanticTarget.flatMap { axString($0,kAXRoleAttribute) }
            let targetInWebArea = targetElement.map { isInsideWebArea($0) } ?? false
            let targetInWebMenu = targetInWebArea && (targetElement.map { isInsideWebMenu($0) } ?? false)
            let targetAdvertisedPress = targetElement.map { axActions($0).contains(kAXPressAction) } ?? false
            let isNativeAppKitButton = !targetInWebArea && (targetRole.map { [kAXButtonRole,kAXCheckBoxRole,kAXRadioButtonRole,kAXMenuItemRole,kAXPopUpButtonRole].contains($0) } ?? false)
            let explicitCoords = (p["x"] != nil || p["y"] != nil) && e == nil
            let hasWindowMain:Bool = {
                if (ax(t.element,kAXMainAttribute) as? Bool == true) || (ax(t.element,kAXFocusedAttribute) as? Bool == true) { return true }
                let root = AXUIElementCreateApplication(s.pid)
                if let w = ax(root,kAXFocusedWindowAttribute) ?? ax(root,kAXMainWindowAttribute), CFEqual(w,t.element) { return true }
                var mainSettable = DarwinBoolean(false)
                return !t.app.isActive &&
                    AXUIElementIsAttributeSettable(t.element,kAXMainAttribute as CFString,&mainSettable) == .success &&
                    mainSettable.boolValue
            }()
            let canTargetedPointer = privateInput.available && privateInput.enabled && CGPreflightListenEventAccess() && hasWindowMain && (e == nil || e!.frame != nil)
            let preferPointer = shouldPreferTargetedPointer(
                canTargetedPointer: canTargetedPointer,
                explicitCoords: explicitCoords,
                isNativeAppKitButton: isNativeAppKitButton,
                targetInWebArea: targetInWebArea,
                targetInWebMenu: targetInWebMenu,
                targetRole: targetRole,
                advertisedPress: targetAdvertisedPress,
                appIsActive: t.app.isActive,
                hasSemanticTarget: semanticTarget != nil
            )
            let menuTriggerElement:AXUIElement? = (targetRole.map { [kAXPopUpButtonRole,kAXComboBoxRole,kAXMenuButtonRole].contains($0) } == true) ? targetElement : nil
            let expandedBefore:Bool? = menuTriggerElement.flatMap { ax($0,kAXExpandedAttribute) as? Bool }
            // Native NSOutlineView / NSTableView rows (including remote XPC NSOpenPanel file sheets)
            // live in a separate XPC view service and select cleanly via kAXSelectedAttribute.
            let candidateRow:AXUIElement? = {
                for cand in [e?.element, semanticTarget].compactMap({ $0 }) {
                    let r = axString(cand,kAXRoleAttribute)
                    if r == "AXRow" { return cand }
                    if (r == "AXCell" || r == kAXTextFieldRole || r == kAXStaticTextRole),
                       let p1 = ax(cand,kAXParentAttribute), CFGetTypeID(p1) == AXUIElementGetTypeID() {
                        let p1El = p1 as! AXUIElement
                        if axString(p1El,kAXRoleAttribute) == "AXRow" { return p1El }
                        if let p2 = ax(p1El,kAXParentAttribute), CFGetTypeID(p2) == AXUIElementGetTypeID(),
                           axString(p2 as! AXUIElement,kAXRoleAttribute) == "AXRow" {
                            return (p2 as! AXUIElement)
                        }
                    }
                }
                return nil
            }()
            var rowSettable = DarwinBoolean(false)
            if let rowEl = candidateRow, button == "left",
               AXUIElementIsAttributeSettable(rowEl,kAXSelectedAttribute as CFString,&rowSettable) == .success,
               rowSettable.boolValue {
                if let e { _=try revalidate(s,element:e) } else { _=try revalidate(s) }
                // Locate enclosing AXOutline/AXTable and AXSheet once so we can both
                // notify NSOutlineView's selection delegate (AXSelectedRows) and confirm sheets.
                var ancestor:AXUIElement? = rowEl
                var tableEl:AXUIElement? = nil
                var sheetEl:AXUIElement? = nil
                for _ in 0..<14 {
                    guard let cur = ancestor else { break }
                    let r = axString(cur,kAXRoleAttribute)
                    if tableEl == nil && (r == "AXOutline" || r == "AXTable") { tableEl = cur }
                    if r == "AXSheet" { sheetEl = cur; break }
                    if let p = ax(cur,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() {
                        ancestor = (p as! AXUIElement)
                    } else { break }
                }
                try state.dispatch(generation) {
                    var selectedAny = false
                    if let tbl = tableEl {
                        var rowsSettable = DarwinBoolean(false)
                        if AXUIElementIsAttributeSettable(tbl,kAXSelectedRowsAttribute as CFString,&rowsSettable) == .success,
                           rowsSettable.boolValue,
                           AXUIElementSetAttributeValue(tbl,kAXSelectedRowsAttribute as CFString,[rowEl] as CFArray) == .success {
                            selectedAny = true
                        }
                    }
                    if AXUIElementSetAttributeValue(rowEl,kAXSelectedAttribute as CFString,kCFBooleanTrue) == .success {
                        selectedAny = true
                    }
                    guard selectedAny else {
                        throw NativeError("delivery_failed","AXRow selection rejected")
                    }
                }
                let rowNowSelected = (ax(rowEl,kAXSelectedAttribute) as? Bool == true)
                let tableHasRow:Bool = {
                    guard let tbl = tableEl, let list = ax(tbl,kAXSelectedRowsAttribute) as? [AXUIElement] else { return false }
                    return list.contains { CFEqual($0,rowEl) }
                }()
                verified = rowNowSelected || tableHasRow
                verification = verified ? "AXRow selected via AXSelectedRows/kAXSelectedAttribute." : "AXRow selection requested."
                route = "accessibility"
                if count == 2, let sheet = sheetEl {
                    // Double-clicking a row inside an NSOpenPanel AXSheet atomically confirms
                    // via the sheet's AXDefaultButton or an AXButton STRICTLY inside `sheet`
                    // (never scanning parent-window elements behind the sheet).
                    var confirmBtn:AXUIElement? = nil
                    if let defObj = ax(sheet,kAXDefaultButtonAttribute), CFGetTypeID(defObj) == AXUIElementGetTypeID() {
                        confirmBtn = (defObj as! AXUIElement)
                    } else {
                        let primaryTitles = Set(["打开","Open","存储","Save"])
                        let fallbackTitles = Set(["选择","Choose","好","OK"])
                        var fallbackBtn:AXUIElement? = nil
                        var sq:[AXUIElement] = [sheet]; var si = 0
                        while si < sq.count && si < 200 {
                            let node = sq[si]; si += 1
                            let r = axString(node,kAXRoleAttribute)
                            if r == kAXButtonRole, let title = axString(node,kAXTitleAttribute,limit:64) {
                                if primaryTitles.contains(title) { confirmBtn = node; break }
                                if fallbackBtn == nil && fallbackTitles.contains(title) { fallbackBtn = node }
                            }
                            if r != "AXOutline" && r != "AXTable",
                               let ch = ax(node,kAXChildrenAttribute) as? [AXUIElement] {
                                sq.append(contentsOf:ch)
                            }
                        }
                        if confirmBtn == nil { confirmBtn = fallbackBtn }
                    }
                    if let defBtn = confirmBtn {
                        for _ in 0..<16 {
                            if ax(defBtn,kAXEnabledAttribute) as? Bool != false { break }
                            Thread.sleep(forTimeInterval:0.025)
                        }
                        if ax(defBtn,kAXEnabledAttribute) as? Bool != false {
                            try state.dispatch(generation) {
                                _ = AXUIElementPerformAction(defBtn,kAXPressAction as CFString)
                            }
                            verified = true
                            verification = "AXRow selected and sheet confirm button pressed."
                        } else {
                            verification = "AXRow selected, but sheet confirm button remained disabled."
                        }
                    }
                }
            } else if !preferPointer,let element=semanticTarget,count==1,button=="left" {
                let advertisedPress = axActions(element).contains(kAXPressAction)
                // Chromium / Electron (BrowserAccessibilityCocoa) omits AXPress from
                // AXCopyActionNames for clickable <div>/<span>/<img> web nodes, yet still
                // handles AXUIElementPerformAction(kAXPressAction) via kDoDefault -> DOM click
                // in pure background without activating the window.
                let isWebClickableFallback:Bool = {
                    guard !advertisedPress else { return false }
                    guard let r = axString(element,kAXRoleAttribute),
                          [kAXButtonRole,kAXPopUpButtonRole,"AXGroup","AXStaticText","AXImage","AXGenericElement","AXList","AXTab","AXHeading","AXCell"].contains(r) else { return false }
                    var cur:AXUIElement? = element
                    for _ in 0..<24 {
                        guard let c = cur else { break }
                        if axString(c,kAXRoleAttribute) == "AXWebArea" { return true }
                        if let p = ax(c,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() {
                            cur = (p as! AXUIElement)
                        } else { break }
                    }
                    return false
                }()
                if advertisedPress {
                    if let e { _=try revalidate(s,element:e) } else { _=try revalidate(s) }
                    // Readonly web <input> dropdown controllers (e.g. Vue/ElementUI selects) only
                    // focus on AXPress of the input; pressing their parent AXGroup opens the menu.
                    var isReadonlyWebInput = false
                    if targetRole == kAXTextFieldRole {
                        var settable = DarwinBoolean(false)
                        let writable = AXUIElementIsAttributeSettable(element,kAXValueAttribute as CFString,&settable) == .success && settable.boolValue
                        if !writable {
                            var cur:AXUIElement? = element
                            for _ in 0..<24 {
                                guard let c = cur else { break }
                                if axString(c,kAXRoleAttribute) == "AXWebArea" { isReadonlyWebInput = true; break }
                                if let p = ax(c,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() { cur = (p as! AXUIElement) } else { break }
                            }
                        }
                    }
                    try state.dispatch(generation) {
                        guard AXUIElementPerformAction(element,kAXPressAction as CFString) == .success else { throw NativeError("delivery_failed","AXPress was rejected") }
                        if isReadonlyWebInput,
                           let p = ax(element,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() {
                            _ = AXUIElementPerformAction(p as! AXUIElement,kAXPressAction as CFString)
                        }
                    }
                    verification="AXPress accepted; action effect is not inferred from the transport response."
                } else if isWebClickableFallback {
                    if let e { _=try revalidate(s,element:e) } else { _=try revalidate(s) }
                    var pressed = false
                    try state.dispatch(generation) {
                        pressed = (AXUIElementPerformAction(element,kAXPressAction as CFString) == .success)
                    }
                    if pressed {
                        verification="Web AXPress (kDoDefault) accepted in background; action effect is not inferred from the transport response."
                    } else {
                        let group=Int64.random(in:1...Int64.max)
                        try targetedPointer(.down,point:at,button:button,count:1,group:group,snapshot:s,target:t,generation:generation)
                        Thread.sleep(forTimeInterval:0.028)
                        try targetedPointer(.up,point:at,button:button,count:1,group:group,snapshot:s,target:t,generation:generation)
                        route="targeted-pointer"
                    }
                } else {
                    let group=Int64.random(in:1...Int64.max)
                    try targetedPointer(.down,point:at,button:button,count:1,group:group,snapshot:s,target:t,generation:generation)
                    Thread.sleep(forTimeInterval:0.028)
                    try targetedPointer(.up,point:at,button:button,count:1,group:group,snapshot:s,target:t,generation:generation)
                    route="targeted-pointer"
                }
            } else {
                let group=Int64.random(in:1...Int64.max)
                for i in 1...count {
                    try targetedPointer(.down,point:at,button:button,count:i,group:group,snapshot:s,target:t,generation:generation)
                    Thread.sleep(forTimeInterval:0.028)
                    try targetedPointer(.up,point:at,button:button,count:i,group:group,snapshot:s,target:t,generation:generation)
                    if i<count { Thread.sleep(forTimeInterval:0.06) }
                }
                route="targeted-pointer"
                if let trigger = menuTriggerElement {
                    if let before = expandedBefore {
                        let deadline = Date().addingTimeInterval(0.22)
                        while Date() < deadline {
                            try state.check(generation)
                            if let after = ax(trigger,kAXExpandedAttribute) as? Bool, after != before {
                                verified = true
                                verification = "Menu trigger AXExpanded changed (\(before) -> \(after)) via targeted-pointer."
                                break
                            }
                            Thread.sleep(forTimeInterval:0.025)
                        }
                    } else {
                        // Allow async Radix/React portal mount even when aria-expanded is omitted.
                        let deadline = Date().addingTimeInterval(0.12)
                        while Date() < deadline {
                            try state.check(generation)
                            Thread.sleep(forTimeInterval:0.02)
                        }
                    }
                }
            }
        case "axAction":
            guard let e else { throw NativeError("invalid_params","axAction requires elementRef") }
            let action=try str(p,"axAction",max:128)
            var allowed=Set([kAXPressAction,kAXIncrementAction,kAXDecrementAction,kAXConfirmAction,kAXCancelAction,kAXShowMenuAction,kAXPickAction,kAXRaiseAction,"AXScrollToVisible","AXScrollUpByPage","AXScrollDownByPage","AXScrollLeftByPage","AXScrollRightByPage"])
            if s.bundle != "com.apple.finder" && (e.role == "AXCell" || e.role == "AXRow") {
                allowed.insert("AXOpen")
            }
            guard allowed.contains(action),axActions(e.element).contains(action),action != kAXRaiseAction else { throw NativeError("unsupported","AX action is not advertised or not permitted in this mode") }
            _=try revalidate(s,element:e)
            try state.dispatch(generation) { guard AXUIElementPerformAction(e.element,action as CFString) == .success else { throw NativeError("delivery_failed","AX action rejected") } }
        case "press":
            let chord=try KeyChord.parse(str(p,"key",max:128))
            if mode != "preserve" {try prepareKeyboard(s,t,p,generation:generation);try key(chord,point:at,snapshot:s,target:t,generation:generation);route="app-key"}
            else {
                if let e {
                    _=try revalidate(s,element:e)
                    var focusSettable = DarwinBoolean(false)
                    if AXUIElementIsAttributeSettable(e.element,kAXFocusedAttribute as CFString,&focusSettable) == .success, focusSettable.boolValue {
                        _ = AXUIElementSetAttributeValue(e.element,kAXFocusedAttribute as CFString,kCFBooleanTrue)
                    }
                    rawFocus = e.element
                }
                try targetedKey(chord,point:at,snapshot:s,target:t,generation:generation);route="targeted-key"
            }
        case "scroll":
            let direction=try str(p,"direction",max:8)
            guard ["up","down","left","right"].contains(direction) else { throw NativeError("invalid_params","Invalid scroll direction") }
            let amount=try boundedInt(p["amount"],300,1,3000)
            let semantic=["up":"AXScrollUpByPage","down":"AXScrollDownByPage","left":"AXScrollLeftByPage","right":"AXScrollRightByPage"][direction]!
            if let e,axActions(e.element).contains(semantic) {
                let pageSize=(direction=="up" || direction=="down") ? (e.frame?.height ?? s.frame.height) : (e.frame?.width ?? s.frame.width)
                let pages=max(1,min(20,Int(ceil(Double(amount)/max(1,pageSize)))))
                route="accessibility-page-approximation";verification="This AX control exposes page scrolling only; requested pixels were rounded up to \(pages) page action(s), not verified pixel displacement."
                for _ in 0..<pages {
                    _=try revalidate(s,element:e)
                    try state.dispatch(generation) { guard AXUIElementPerformAction(e.element,semantic as CFString) == .success else { throw NativeError("delivery_failed","Semantic scroll rejected") } }
                }
            } else {
                let vertical=(direction=="up" ? 1 : direction=="down" ? -1 : 0)*amount
                let horizontal=(direction=="left" ? 1 : direction=="right" ? -1 : 0)*amount
                guard let event=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:2,wheel1:Int32(vertical),wheel2:Int32(horizontal),wheel3:0) else { throw NativeError("delivery_failed","Cannot construct scroll event") }
                event.location=at;event.setIntegerValueField(.eventSourceUserData,value:WhaleEvents.tag)
                try privateInput.stamp(event,pid:s.pid,window:s.windowID,local:CGPoint(x:at.x-s.frame.minX,y:at.y-s.frame.minY),group:Int64.random(in:1...Int64.max))
                try targetedDispatch(event,s,t,generation:generation);route="targeted-scroll"
            }
        case "drag":
            guard let x=p["toX"] as? Double,let y=p["toY"] as? Double,x.isFinite,y.isFinite,x>=0,y>=0,x<s.frame.width,y<s.frame.height else { throw NativeError("invalid_params","Drag destination must be inside the exact window") }
            let destination=CGPoint(x:s.frame.minX+x,y:s.frame.minY+y)
            let group=Int64.random(in:1...Int64.max)
            try targetedPointer(.down,point:at,button:"left",count:1,group:group,snapshot:s,target:t,generation:generation)
            for step in 1...40 {
                let raw=Double(step)/40
                let f=raw*raw*(3-2*raw)
                let point=CGPoint(x:at.x+(destination.x-at.x)*f,y:at.y+(destination.y-at.y)*f)
                try presentCursor(point:point,phase:"moving",actionID:cursorActionID,snapshot:s,generation:generation,animated:false)
                try targetedPointer(.drag,point:point,button:"left",count:1,group:group,snapshot:s,target:t,generation:generation)
                Thread.sleep(forTimeInterval:0.008)
            }
            try targetedPointer(.up,point:destination,button:"left",count:1,group:group,snapshot:s,target:t,generation:generation);route="targeted-drag"
        default: throw NativeError("unsupported","Unsupported native action")
        }
        try state.check(generation)
        // Action-tuned settling time with cancellation checks; avoids flat 120ms drag on fast edits.
        let settleDuration:TimeInterval = ["setValue","selectText"].contains(action) ? 0.02
            : ["press","type"].contains(action) ? 0.035
            : action == "wait" ? 0.0
            : 0.07
        if settleDuration > 0 {
            let settle=Date().addingTimeInterval(settleDuration)
            while Date()<settle { try state.check(generation);Thread.sleep(forTimeInterval:0.01) }
        }
        let post=try observe(["bundleId":s.bundle,"windowId":Int(s.windowID),"deniedOrigins":s.deniedOrigins,"maxNodes":s.maxNodes,"maxDepth":s.maxDepth],generation:generation)
        return ["dispatch":["route":route,"dispatched":state.dispatchCount != dispatchStart,"verified":verified,"verification":verification,"cursorArrival":arrival],"snapshot":post]
        } catch {
            if state.dispatchCount != dispatchStart {
                let changed=state.pause();state.releaseOwnInputs();if changed {pausedNotification?()}
                throw NativeError("action_uncertain","Input may already have taken effect; do not automatically retry. Resume explicitly and obtain a fresh observation.",details:["dispatched":true,"verified":false,"requiresObservation":true,"doNotRetry":true,"cause":(error as? NativeError)?.code ?? "native_failure"])
            }
            throw error
        }
    }
    func textParam(_ p:[String:Any],preferred:String,allowEmpty:Bool) throws -> String {
        guard let text=p[preferred] as? String,(allowEmpty || !text.isEmpty),text.utf8.count<=16384,!text.unicodeScalars.contains(where:{$0.value==0}) else { throw NativeError("invalid_params","Text must be a bounded Unicode string without NUL") }
        return text
    }
    private func isInsideWebArea(_ element:AXUIElement) -> Bool {
        var cur:AXUIElement? = element
        for _ in 0..<56 {
            guard let c = cur else { break }
            if axString(c,kAXRoleAttribute) == "AXWebArea" { return true }
            if let p = ax(c,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() {
                cur = (p as! AXUIElement)
            } else { break }
        }
        return false
    }
    private func isInsideWebMenu(_ element:AXUIElement) -> Bool {
        var cur:AXUIElement? = element
        for _ in 0..<8 {
            guard let c = cur else { break }
            if let r = axString(c,kAXRoleAttribute) {
                if r == "AXMenu" || r == "AXPopover" { return true }
                if r == "AXWebArea" || r == kAXWindowRole { return false }
            }
            if let p = ax(c,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() {
                cur = (p as! AXUIElement)
            } else { break }
        }
        return false
    }
    private func normalizedReadBackMatches(_ actual:String?,_ expected:String) -> Bool {
        guard let actual else { return expected.isEmpty }
        if actual == expected { return true }
        // React/ProseMirror/contenteditable fields frequently maintain a trailing newline.
        let a = actual.trimmingCharacters(in:.newlines)
        let b = expected.trimmingCharacters(in:.newlines)
        return a == b
    }
    private func waitForAXValueMatch(_ element:AXUIElement,expected:String,generation:UInt64,isWeb:Bool) -> Bool {
        if normalizedReadBackMatches(axString(element,kAXValueAttribute,limit:65536),expected) { return true }
        let polls = isWeb ? 6 : 2
        for _ in 0..<polls {
            if (try? state.check(generation)) == nil { return false }
            Thread.sleep(forTimeInterval:0.03)
            if normalizedReadBackMatches(axString(element,kAXValueAttribute,limit:65536),expected) { return true }
        }
        return false
    }
    func setAXValue(_ s:SnapshotRecord,_ e:ElementRecord,_ text:String,generation:UInt64) throws {
        guard [kAXTextFieldRole,kAXTextAreaRole,kAXComboBoxRole].contains(e.role) else { throw NativeError("unsupported","setValue is limited to editable text controls") }
        var settable=DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(e.element,kAXValueAttribute as CFString,&settable) == .success,settable.boolValue else { throw NativeError("unsupported","AXValue is not settable") }
        _=try revalidate(s,element:e)
        let inWeb = isInsideWebArea(e.element)
        try state.dispatch(generation) {
            var focusSettable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(e.element,kAXFocusedAttribute as CFString,&focusSettable) == .success, focusSettable.boolValue {
                _ = AXUIElementSetAttributeValue(e.element,kAXFocusedAttribute as CFString,kCFBooleanTrue)
            }
            // In Chromium/Electron webviews (React, Vue, ProseMirror), replacing text via
            // kAXSelectedTextRangeAttribute + kAXSelectedTextAttribute routes through the
            // native editor command and dispatches real DOM `beforeinput`/`input` events so
            // framework state stays synchronized without stealing foreground focus.
            var appliedViaSelection = false
            if inWeb {
                var rangeSettable = DarwinBoolean(false)
                var selTextSettable = DarwinBoolean(false)
                if AXUIElementIsAttributeSettable(e.element,kAXSelectedTextRangeAttribute as CFString,&rangeSettable) == .success,
                   rangeSettable.boolValue,
                   AXUIElementIsAttributeSettable(e.element,kAXSelectedTextAttribute as CFString,&selTextSettable) == .success,
                   selTextSettable.boolValue {
                    let existingLen = ((axString(e.element,kAXValueAttribute,limit:65536) ?? "") as NSString).length
                    var fullRange = CFRange(location:0,length:existingLen)
                    if let axRange = AXValueCreate(.cfRange,&fullRange),
                       AXUIElementSetAttributeValue(e.element,kAXSelectedTextRangeAttribute as CFString,axRange) == .success,
                       AXUIElementSetAttributeValue(e.element,kAXSelectedTextAttribute as CFString,text as CFString) == .success {
                        appliedViaSelection = true
                    }
                }
            }
            if !appliedViaSelection {
                guard AXUIElementSetAttributeValue(e.element,kAXValueAttribute as CFString,text as CFString) == .success else { throw NativeError("delivery_failed","AX value assignment rejected") }
            } else if !self.normalizedReadBackMatches(axString(e.element,kAXValueAttribute,limit:65536),text) {
                // Fallback to direct AXValue assignment if the web editor ignored selection replacement.
                _ = AXUIElementSetAttributeValue(e.element,kAXValueAttribute as CFString,text as CFString)
            }
        }
    }
    func selectText(_ s:SnapshotRecord,_ e:ElementRecord,_ p:[String:Any],generation:UInt64) throws {
        let selection=p["selection"] as? [String:Any] ?? p
        guard let needle=selection["text"] as? String,!needle.isEmpty,needle.utf8.count<=8192,
              let value=axString(e.element,kAXValueAttribute,limit:65536) else { throw NativeError("invalid_params","A bounded selection object and readable text value are required") }
        let ns=value as NSString;let prefix=selection["prefix"] as? String ?? "";let suffix=selection["suffix"] as? String ?? ""
        let combined=prefix+needle+suffix
        let first=ns.range(of:combined)
        guard first.location != NSNotFound,ns.range(of:combined,options:[],range:NSRange(location:first.location+first.length,length:ns.length-first.location-first.length)).location==NSNotFound else { throw NativeError("ambiguous_selection","Text selection must match uniquely") }
        var range=CFRange(location:first.location+(prefix as NSString).length,length:(needle as NSString).length)
        guard let axRange=AXValueCreate(.cfRange,&range) else { throw NativeError("unsupported","Unable to construct text range") }
        var settable=DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(e.element,kAXSelectedTextRangeAttribute as CFString,&settable) == .success,settable.boolValue else { throw NativeError("unsupported","Selection range is not settable") }
        _=try revalidate(s,element:e)
        try state.dispatch(generation) { guard AXUIElementSetAttributeValue(e.element,kAXSelectedTextRangeAttribute as CFString,axRange) == .success else { throw NativeError("delivery_failed","Selection was rejected") } }
        var read=CFRange();guard let result=ax(e.element,kAXSelectedTextRangeAttribute),CFGetTypeID(result)==AXValueGetTypeID(),AXValueGetValue(result as! AXValue,.cfRange,&read),read.location==range.location,read.length==range.length else { throw NativeError("verification_failed","Selection read-back did not match") }
    }
    func actionPoint(_ p:[String:Any],action:String,snapshot s:SnapshotRecord,element:ElementRecord?) throws -> CGPoint {
        if p["x"] != nil || p["y"] != nil {
            guard let x=p["x"] as? Double,let y=p["y"] as? Double,x.isFinite,y.isFinite,x>=0,y>=0,x<s.frame.width,y<s.frame.height else { throw NativeError("invalid_params","Coordinates must be finite window-local points inside target") }
            return CGPoint(x:s.frame.minX+x,y:s.frame.minY+y)
        }
        if let e=element {
            if let live=axFrame(e.element), live.width>0, live.height>0, s.frame.intersects(live) {
                let visible = live.intersection(s.frame)
                if !visible.isNull, visible.width > 0, visible.height > 0 {
                    return CGPoint(x:visible.midX,y:visible.midY)
                }
                return CGPoint(x:live.midX,y:live.midY)
            }
            if let frame=e.frame {
                let visible = frame.intersection(s.frame)
                if !visible.isNull, visible.width > 0, visible.height > 0 {
                    return CGPoint(x:visible.midX,y:visible.midY)
                }
                return CGPoint(x:frame.midX,y:frame.midY)
            }
        }
        // Only keep keyboard/wait actions anchored on the visible focused input control
        // (or existing cursor position on this window). Window-level scroll stays centered.
        if ["press","type","wait"].contains(action) {
            let root=AXUIElementCreateApplication(s.pid)
            if let focused=ax(root,kAXFocusedUIElementAttribute),CFGetTypeID(focused)==AXUIElementGetTypeID() {
                let focusedEl=focused as! AXUIElement
                if !isSecure(focusedEl),let owner=ax(focusedEl,kAXWindowAttribute),CFEqual(owner,s.window),
                   let f=axFrame(focusedEl),f.width>0,f.height>0,
                   s.frame.width>8,s.frame.height>8,s.frame.intersects(f),
                   f.width<s.frame.width*0.92,f.height<s.frame.height*0.85 {
                    let visible=f.intersection(s.frame)
                    if !visible.isNull,visible.width>0,visible.height>0 {
                        let cx=min(max(visible.midX,s.frame.minX+4),s.frame.maxX-4)
                        let cy=min(max(visible.midY,s.frame.minY+4),s.frame.maxY-4)
                        return CGPoint(x:cx,y:cy)
                    }
                }
            }
            let existing:CGPoint? = Thread.isMainThread
                ? self.overlay?.currentPoint(forWindow:s.windowID)
                : DispatchQueue.main.sync(execute:{ self.overlay?.currentPoint(forWindow:s.windowID) })
            if let existing,s.frame.contains(existing) {
                return existing
            }
        }
        return CGPoint(x:s.frame.midX,y:s.frame.midY)
    }
    func semanticClickTarget(_ s:SnapshotRecord,_ e:ElementRecord?,point:CGPoint) throws -> AXUIElement? {
        if let e { return e.element }
        let root=AXUIElementCreateApplication(s.pid);var hit:AXUIElement?
        guard AXUIElementCopyElementAtPosition(root,Float(point.x),Float(point.y),&hit) == .success,let hit,!isSecure(hit) else { return nil }
        if let cached=s.elements.values.first(where:{CFEqual($0.element,hit)}) {
            _=try revalidate(s,element:cached)
            return hit
        }
        // Empty layout/image AXGroup containers inside AXWebArea (e.g. CSS background-image
        // thumbnails) are skipped from the compact tree; allow hit-tested web nodes that
        // belong to the exact observed window to receive background Web AXPress.
        if let owner=ax(hit,kAXWindowAttribute),CFEqual(owner,s.window) {
            var cur:AXUIElement? = hit
            for _ in 0..<24 {
                guard let c = cur else { break }
                if axString(c,kAXRoleAttribute) == "AXWebArea" { _=try revalidate(s); return hit }
                if let p = ax(c,kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() { cur = (p as! AXUIElement) } else { break }
            }
        }
        return nil
    }
    func foreground(_ t:WindowTarget,_ p:[String:Any],generation:UInt64) throws {
        guard p["foregroundApproved"] as? Bool == true else { throw NativeError("approval_required","Foreground input requires a separate trusted approval") }
        try state.beginRawInput(generation)
        guard CGPreflightListenEventAccess() else { throw NativeError("permission_denied","Foreground mode requires Input Monitoring so human input can cancel safely") }
        let monitorReady=DispatchQueue.main.sync { () -> Bool in
            if eventMonitor == nil { eventMonitor=WhaleEvents(state:state,onPause:{ [weak self] in self?.pausedNotification?() }) }
            return eventMonitor?.start() ?? false
        }
        guard monitorReady else { throw NativeError("permission_denied","Human-input cancellation monitor is unavailable") }
        for key in UInt16(0)...UInt16(127) {
            guard !CGEventSource.keyState(.combinedSessionState,key:key) else { throw NativeError("human_input_active","A physical key is held; refusing foreground takeover") }
        }
        for button in UInt32(0)...UInt32(2) {
            if let b=CGMouseButton(rawValue:button),CGEventSource.buttonState(.combinedSessionState,button:b) { throw NativeError("human_input_active","A mouse button is held; refusing foreground takeover") }
        }
        try state.check(generation)
        // Never auto-activate: foreground compatibility is safe only when the user has
        // explicitly made the exact target app/window active; avoids a focus race.
        guard t.app.isActive else { throw NativeError("foreground_required","Bring the target application to the foreground before retrying") }
        try checkForegroundIdentity(t)
    }
    func checkForegroundIdentity(_ target:WindowTarget) throws {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier==target.app.processIdentifier else { throw NativeError("focus_changed","Target is no longer foreground") }
        let root=AXUIElementCreateApplication(target.app.processIdentifier)
        guard let focused=ax(root,kAXFocusedWindowAttribute) ?? ax(root,kAXMainWindowAttribute),CFEqual(focused,target.element) else { throw NativeError("focus_changed","The exact target window is not focused") }
        if let element=ax(root,kAXFocusedUIElementAttribute),CFGetTypeID(element)==AXUIElementGetTypeID(),isSecure(element as! AXUIElement) {throw NativeError("secure_content","Focused secure control cannot receive input")}
    }
    func checkKeyboardTarget(_ target:WindowTarget) throws {
        let root=AXUIElementCreateApplication(target.app.processIdentifier)
        guard let focused=ax(root,kAXFocusedUIElementAttribute),CFGetTypeID(focused)==AXUIElementGetTypeID() else {throw NativeError("focus_changed","No exact keyboard target is exposed")}
        let element=focused as! AXUIElement
        guard !isSecure(element),let owner=ax(element,kAXWindowAttribute),CFEqual(owner,target.element) else {throw NativeError("secure_content","Keyboard focus is secure or belongs to another window")}
        if let expected=rawFocus,!CFEqual(element,expected) {throw NativeError("focus_changed","Keyboard focus no longer matches the requested elementRef")}
    }
    private func prepareKeyboard(_ s:SnapshotRecord,_ t:WindowTarget,_ p:[String:Any],generation:UInt64) throws {
        guard p["foregroundApproved"] as? Bool == true, s.complete else {throw NativeError("incomplete_observation","A fresh, complete and admitted action is required")}
        try assertCaptureSafety(s)
        // Always enforce full foreground raw-input preflight (beginRawInput, Input Monitoring,
        // WhaleEvents cancellation tap, held-input check, and active target verification).
        // Background keyboard input belongs exclusively on mode="preserve" (targetedKey/Unicode).
        try foreground(t,p,generation:generation)
        try checkKeyRecipient(s,t,generation:generation)
    }
    private func checkKeyRecipient(_ s:SnapshotRecord,_ t:WindowTarget,generation:UInt64) throws {
        try state.check(generation);_=try revalidate(s)
        let root=AXUIElementCreateApplication(s.pid)
        guard let window=ax(root,kAXFocusedWindowAttribute) ?? ax(root,kAXMainWindowAttribute),CFEqual(window,t.element) else {throw NativeError("focus_changed","The application no longer owns this focus target")}
        try checkKeyboardTarget(t)
    }
    private func releaseKey(_ event:CGEvent,_ s:SnapshotRecord) {
        guard let app=NSRunningApplication(processIdentifier:s.pid),!app.isTerminated,app.bundleIdentifier==s.bundle,processStartIdentity(for:app)==s.processStart else {return}
        event.postToPid(s.pid)
    }

    func checkForeground(_ s:SnapshotRecord,_ t:WindowTarget,generation:UInt64) throws {
        try state.check(generation);_=try revalidate(s);try checkForegroundIdentity(t)
    }
    enum PointerPhase { case down,up,drag }
    private func verifyBetweenKeyDownAndUp(_ snapshot:SnapshotRecord,_ target:WindowTarget,wasActive:Bool,generation:UInt64) throws {
        try state.check(generation)
        guard !target.app.isTerminated,processStartIdentity(for:target.app)==snapshot.processStart else {
            throw NativeError("stale_snapshot","Target process changed mid-keystroke")
        }
        if wasActive {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier==target.app.processIdentifier else {
                throw NativeError("focus_changed","Target is no longer foreground")
            }
        }
        let root=AXUIElementCreateApplication(target.app.processIdentifier)
        if let focused=ax(root,kAXFocusedUIElementAttribute),CFGetTypeID(focused)==AXUIElementGetTypeID(),isSecure(focused as! AXUIElement) {
            throw NativeError("secure_content","Focused secure control cannot receive key-up")
        }
    }
    func key(_ chord:KeyChord,point:CGPoint?=nil,snapshot:SnapshotRecord,target:WindowTarget,generation:UInt64) throws {
        try checkKeyRecipient(snapshot,target,generation:generation)
        let wasActive=target.app.isActive
        let src=CGEventSource(stateID:.hidSystemState)
        guard let down=CGEvent(keyboardEventSource:src,virtualKey:chord.code,keyDown:true),let up=CGEvent(keyboardEventSource:src,virtualKey:chord.code,keyDown:false) else { throw NativeError("delivery_failed","Cannot construct key event") }
        down.flags=chord.flags;up.flags=chord.flags
        // Respect SkyLight keyboard denylist; only stamp/route via SkyLight when admitted for keyboard.
        let useSkyLight = (try? privateInput.require(snapshot.bundle,keyboard:true)) != nil
        if useSkyLight {
            let pt=point ?? CGPoint(x:snapshot.frame.midX,y:snapshot.frame.midY)
            let local=CGPoint(x:pt.x-snapshot.frame.minX,y:pt.y-snapshot.frame.minY)
            let group=Int64.random(in:1...Int64.max)
            for event in [down,up] { try privateInput.stamp(event,pid:snapshot.pid,window:snapshot.windowID,local:local,group:group) }
        } else {
            for event in [down,up] {event.setIntegerValueField(.eventSourceUserData,value:WhaleEvents.tag)}
        }
        let token="foreground-key-\(chord.code)"
        let sendEvent:(CGEvent) throws -> Void = { event in
            if useSkyLight { try self.privateInput.send(event,pid:snapshot.pid) }
            else { event.postToPid(snapshot.pid) }
        }
        let cleanup:()->Void = { [weak self] in
            guard let self else { return }
            if useSkyLight {
                guard let app=NSRunningApplication(processIdentifier:snapshot.pid),!app.isTerminated,app.bundleIdentifier==snapshot.bundle,processStartIdentity(for:app)==snapshot.processStart else { return }
                try? self.privateInput.send(up,pid:snapshot.pid)
            } else {
                self.releaseKey(up,snapshot)
            }
        }
        var sendErr:Error?
        try state.dispatchTracking(generation,token:token,release:cleanup) { do { try sendEvent(down) } catch { sendErr=error } }
        if let sendErr { state.removeRelease(token); throw sendErr }
        Thread.sleep(forTimeInterval:0.012)
        try verifyBetweenKeyDownAndUp(snapshot,target,wasActive:wasActive,generation:generation)
        try state.dispatchRelease(generation,token:token) { do { try sendEvent(up) } catch { sendErr=error } }
        if let sendErr { throw sendErr }
    }
    func typeUnicode(_ text:String,snapshot:SnapshotRecord,target:WindowTarget,generation:UInt64) throws {
        for character in text {
            try checkKeyRecipient(snapshot,target,generation:generation)
            let wasActive=target.app.isActive
            let units=Array(String(character).utf16)
            guard units.count<=128,let down=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:true),let up=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:false) else { throw NativeError("unsupported","Unicode grapheme exceeds input limit") }
            units.withUnsafeBufferPointer { buffer in down.keyboardSetUnicodeString(stringLength:units.count,unicodeString:buffer.baseAddress!);up.keyboardSetUnicodeString(stringLength:units.count,unicodeString:buffer.baseAddress!) }
            down.flags=[];up.flags=[]
            for event in [down,up] { event.setIntegerValueField(.eventSourceUserData,value:WhaleEvents.tag) }
            try state.dispatchTracking(generation,token:"foreground-unicode",release:{[weak self] in self?.releaseKey(up,snapshot)}) {down.postToPid(snapshot.pid)}
            try verifyBetweenKeyDownAndUp(snapshot,target,wasActive:wasActive,generation:generation)
            try state.dispatchRelease(generation,token:"foreground-unicode") { up.postToPid(snapshot.pid) }
            Thread.sleep(forTimeInterval:0.005)
        }
    }
    // Set by protocol startup; invoked only for pause metadata, never content.
    static var unused=0
}
// Notification callback is stored outside the engine extension's instance layout.
private var enginePauseCallback: (() -> Void)?
extension NativeEngine { var pausedNotification:(() -> Void)? {get {enginePauseCallback} set {enginePauseCallback=newValue}} }

final class WhaleEvents {
    static let tag:Int64=0x5748414C45
    let state:SafetyState
    let onPause:()->Void
    private let cancellation=DispatchQueue(label:"local.antigravity.starlight-cursor.interruption",qos:.userInteractive)
    private var tap:CFMachPort?
    private var source:CFRunLoopSource?
    init(state:SafetyState,onPause:@escaping ()->Void) {self.state=state;self.onPause=onPause}
    func start() -> Bool {
        if let tap {CGEvent.tapEnable(tap:tap,enable:true);return CGEvent.tapIsEnabled(tap:tap)}
        guard CGPreflightListenEventAccess() else {return false}
        let types:[CGEventType]=[.keyDown,.keyUp,.flagsChanged,.leftMouseDown,.leftMouseUp,.rightMouseDown,.rightMouseUp,.mouseMoved,.leftMouseDragged,.rightMouseDragged,.scrollWheel]
        let mask=types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let context=Unmanaged.passUnretained(self).toOpaque()
        tap=CGEvent.tapCreate(tap:.cgSessionEventTap,place:.headInsertEventTap,options:.listenOnly,eventsOfInterest:mask,callback:{ _,type,event,raw in
            guard let raw else {return Unmanaged.passUnretained(event)}
            let monitor=Unmanaged<WhaleEvents>.fromOpaque(raw).takeUnretainedValue()
            let disabled=type == .tapDisabledByTimeout || type == .tapDisabledByUserInput
            if disabled,let t=monitor.tap {CGEvent.tapEnable(tap:t,enable:true)}
            let escape=type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode)==53
            let isClick=type == .leftMouseDown || type == .rightMouseDown
            if disabled || event.getIntegerValueField(.eventSourceUserData) != WhaleEvents.tag {
                let clickOnTarget: Bool? = isClick ? monitor.state.backgroundClickTargetsWindow(at: event.location) : nil
                if let ticket=monitor.state.interruptionTicket(isEscape:escape,force:disabled,isClick:isClick,location:event.location,isClickOnTarget:clickOnTarget,liveTap:true) {
                    let shouldMarkUserStop = !disabled
                    // Never block the system event-tap thread on AX dispatch or
                    // cleanup. A later explicit resume invalidates an old ticket.
                    monitor.cancellation.async { [weak monitor] in
                        guard let monitor,monitor.state.interruptIfCurrent(ticket,userStop:shouldMarkUserStop) else {return}
                        monitor.state.releaseOwnInputs();monitor.onPause()
                    }
                }
            }
            return Unmanaged.passUnretained(event)
        },userInfo:context)
        guard let tap else {return false}
        source=CFMachPortCreateRunLoopSource(kCFAllocatorDefault,tap,0)
        if let source {CFRunLoopAddSource(CFRunLoopGetMain(),source,.commonModes)}
        CGEvent.tapEnable(tap:tap,enable:true)
        return true
    }
    deinit {if let tap {CGEvent.tapEnable(tap:tap,enable:false)};if let source {CFRunLoopRemoveSource(CFRunLoopGetMain(),source,.commonModes)}}
}
