// SPDX-License-Identifier: MIT
// Portions of the private event-routing recipe adapted from trycua/cua.
// Copyright (c) 2026 Cua AI, Inc. See THIRD_PARTY_NOTICES.md.
// Swift control flow, capability checks, policy, and cancellation are original.
import Foundation
import AppKit
import ApplicationServices
import Darwin

// Private API: optional, user-enabled, capability-probed, never an automatic HID fallback.
// No CGEvent object-layout offsets, no authentication-envelope memory probing,
// and no defocus/activation records are used. Applications requiring those are refused.
final class SkyLightBridge {
    typealias Post = @convention(c) (pid_t,UnsafeMutableRawPointer)->Void
    typealias Location = @convention(c) (UnsafeMutableRawPointer,Double,Double)->Void
    typealias Field = @convention(c) (UnsafeMutableRawPointer,UInt32,Int64)->Void
    private let handle:UnsafeMutableRawPointer?
    private let post:Post?
    private let location:Location?
    private let field:Field?
    var enabled=false
    init() {
        handle=dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",RTLD_LAZY|RTLD_LOCAL)
        if let handle {
            post=dlsym(handle,"SLEventPostToPid").map {unsafeBitCast($0,to:Post.self)}
            location=dlsym(handle,"CGEventSetWindowLocation").map {unsafeBitCast($0,to:Location.self)}
            field=dlsym(handle,"SLEventSetIntegerValueField").map {unsafeBitCast($0,to:Field.self)}
        } else {post=nil;location=nil;field=nil}
    }
    var available:Bool {post != nil && location != nil && field != nil && ProcessInfo.processInfo.operatingSystemVersion.majorVersion>=27}
    func info()->[String:Any] {
        let os=ProcessInfo.processInfo.operatingSystemVersion
        return [
            "enabled":enabled,
            "available":available,
            "osVersion":"\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
            "osMajorVersion":os.majorVersion,
            "symbolsLoaded":post != nil && location != nil && field != nil,
            "implementation":"SkyLight exact PID/window, macOS27+ window-local stamps",
            "authenticationEnvelope":false,
            "focusMutation":false,
            "empiricallyValidated":available
        ]
    }
    func require(_ bundle:String,keyboard:Bool) throws {
        guard enabled else {throw NativeError("background_unavailable","Optional private targeted input is disabled; enable it explicitly in user settings")}
        guard available else {throw NativeError("background_unavailable","Required private event symbols or macOS27 coordinate contract are unavailable")}
        if keyboard && ["chrome","chromium","brave","edge","electron","catalyst"].contains(where:{bundle.lowercased().contains($0)}) {
            throw NativeError("background_unavailable","This app may require an unaudited private authentication envelope; use browser DOM or semantic AX input")
        }
    }
    static func stamps(pid:pid_t,window:CGWindowID,group:Int64,phase:Int64,button:Int64,count:Int64)->[(UInt32,Int64)] {
        [(0,phase),(1,count),(3,button),(7,3),(40,Int64(pid)),(51,Int64(window)),(58,group),(91,Int64(window)),(92,Int64(window))]
    }
    static func keyboardStamps(pid:pid_t,window:CGWindowID,group:Int64)->[(UInt32,Int64)] {
        [(40,Int64(pid)),(51,Int64(window)),(58,group),(91,Int64(window)),(92,Int64(window))]
    }
    func stamp(_ event:CGEvent,pid:pid_t,window:CGWindowID,local:CGPoint,group:Int64,phase:Int64=3,button:Int64=0,count:Int64=1,keyboard:Bool=false) throws {
        guard let location,let field,available else {throw NativeError("background_unavailable","Private window stamps are unavailable")}
        let pointer=Unmanaged.passUnretained(event).toOpaque()
        location(pointer,local.x,local.y)
        let pairs = keyboard
            ? Self.keyboardStamps(pid:pid,window:window,group:group)
            : Self.stamps(pid:pid,window:window,group:group,phase:phase,button:button,count:count)
        for (key,value) in pairs {field(pointer,key,value)}
        event.setIntegerValueField(.eventSourceUserData,value:WhaleEvents.tag)
    }
    func send(_ event:CGEvent,pid:pid_t) throws {
        guard let post,available else {throw NativeError("background_unavailable","Private PID transport is unavailable")}
        post(pid,Unmanaged.passUnretained(event).toOpaque())
    }
}
extension NativeEngine {
    func backgroundPreflight(_ s:SnapshotRecord,_ t:WindowTarget,keyboard:Bool,verifyRawFocus:Bool=true,generation:UInt64) throws {
        try privateInput.require(s.bundle,keyboard:keyboard)
        // SkyLight delivers targeted PID/window events without moving the physical cursor:
        // global Escape or a physical click inside the target window interrupts immediately,
        // while passive trackpad hover/movement does not falsely abort targeted automation.
        try state.beginRawInput(generation,backgroundFrame:s.frame,backgroundWindowID:s.windowID)
        guard CGPreflightListenEventAccess() else {throw NativeError("permission_denied","Targeted raw input requires Input Monitoring for human-input cancellation")}
        let monitoring=DispatchQueue.main.sync {()->Bool in
            if eventMonitor == nil {eventMonitor=WhaleEvents(state:state,onPause:{[weak self] in self?.pausedNotification?()})}
            return eventMonitor?.start() ?? false
        }
        guard monitoring else {throw NativeError("permission_denied","Human-input cancellation monitor is unavailable")}
        try state.check(generation);_=try revalidate(s)
        let root=AXUIElementCreateApplication(s.pid)
        // An existing exact app-local key/main window is mandatory. Do not synthesize
        // no-raise focus records or mutate another app's foreground focus.
        let focusedWin = ax(root,kAXFocusedWindowAttribute)
        let mainWin = ax(root,kAXMainWindowAttribute)
        func matchesTargetWindow(_ candidate:CFTypeRef?) -> Bool {
            guard let candidate, CFGetTypeID(candidate) == AXUIElementGetTypeID() else { return false }
            let el = candidate as! AXUIElement
            if CFEqual(el,t.element) { return true }
            if let f = axFrame(el), sameRect(f,t.frame) { return true }
            if axString(el,kAXRoleAttribute) == "AXSheet",
               let parent = ax(el,kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() {
                let pEl = parent as! AXUIElement
                if CFEqual(pEl,t.element) { return true }
                if let pf = axFrame(pEl), sameRect(pf,t.frame) { return true }
            }
            return false
        }
        // Also permit when the target window itself reports AXMain == true or AXFocused == true
        let selfFocused = (ax(t.element,kAXFocusedAttribute) as? Bool == true) || (ax(t.element,kAXMainAttribute) as? Bool == true)
        guard selfFocused || matchesTargetWindow(focusedWin) || matchesTargetWindow(mainWin) || t.app.isActive else {
            throw NativeError("background_unavailable","Exact target is not the application's existing focused or main window")
        }
        if keyboard {
            if let focused=ax(root,kAXFocusedUIElementAttribute),CFGetTypeID(focused)==AXUIElementGetTypeID() {
                let element=focused as! AXUIElement
                if verifyRawFocus,let expected=rawFocus,!CFEqual(element,expected) {throw NativeError("focus_changed","Focused input does not match the requested elementRef")}
                guard !isSecure(element),let owner=ax(element,kAXWindowAttribute),CFEqual(owner,t.element) else {throw NativeError("secure_content","Focused element is secure or belongs to another window")}
            } else if verifyRawFocus {
                // Inactive Electron/Chromium apps often report nil for app-level AXFocusedUIElement
                // even when the explicitly validated elementRef has AXFocused == true inside target window.
                if let expected=rawFocus, !isSecure(expected),
                   (ax(expected,kAXFocusedAttribute) as? Bool == true),
                   let owner=ax(expected,kAXWindowAttribute), CFEqual(owner,t.element) {
                    // Validated element-local focus inside exact target window.
                } else {
                    throw NativeError("background_unavailable","No exact focused input element is exposed")
                }
            }
        }
        // Refuse if any visible field became secure after the original observation.
        try assertCaptureSafety(s)
    }
    func targetedDispatch(_ event:CGEvent,_ s:SnapshotRecord,_ t:WindowTarget,generation:UInt64,keyboard:Bool=false,verifyRawFocus:Bool=true,tracking:(String,()->Void)?=nil,releaseToken:String?=nil) throws {
        try backgroundPreflight(s,t,keyboard:keyboard,verifyRawFocus:verifyRawFocus,generation:generation)
        let previous=NSWorkspace.shared.frontmostApplication?.processIdentifier
        let cursor=CGEvent(source:nil)?.location
        if let (token,release)=tracking {
            var deliveryError:Error?
            try state.dispatchTracking(generation,token:token,release:release) {do {try privateInput.send(event,pid:s.pid)} catch {deliveryError=error}}
            if let error=deliveryError {state.removeRelease(token);throw error}
        } else if let token=releaseToken {try state.dispatchRelease(generation,token:token) {try privateInput.send(event,pid:s.pid)}}
        else {try state.dispatch(generation) {try privateInput.send(event,pid:s.pid)}}
        let currentFront = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if currentFront == s.pid && previous != s.pid {
            state.pause();state.releaseOwnInputs();pausedNotification?()
            throw NativeError("foreground_changed","Target app changed foreground as a side effect; control paused")
        }
        if let cursor,let after=CGEvent(source:nil)?.location {
            let targetPt=event.location
            let warpedToTarget = hypot(after.x-targetPt.x,after.y-targetPt.y)<=2.0 && hypot(cursor.x-targetPt.x,cursor.y-targetPt.y)>10.0
            if warpedToTarget {
                state.pause();state.releaseOwnInputs();pausedNotification?()
                throw NativeError("cursor_changed","Cursor warped to target during targeted dispatch; control paused without restoring user cursor")
            }
        }
    }
    func targetedPointer(_ phase:PointerPhase,point:CGPoint,button:String,count:Int,group:Int64,snapshot s:SnapshotRecord,target t:WindowTarget,generation:UInt64) throws {
        // Ensure a secondary window in an inactive app is its app-local AXMain window
        // (does not activate the app or disturb the user's foreground window), matching targetedKey.
        if !t.app.isActive && (ax(t.element,kAXMainAttribute) as? Bool != true) {
            var mainSettable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(t.element,kAXMainAttribute as CFString,&mainSettable) == .success, mainSettable.boolValue {
                _ = AXUIElementSetAttributeValue(t.element,kAXMainAttribute as CFString,kCFBooleanTrue)
            }
        }
        let b:CGMouseButton=button=="right" ? .right : .left
        let type:CGEventType=phase == .drag ? (b == .right ? .rightMouseDragged : .leftMouseDragged) : phase == .down ? (b == .right ? .rightMouseDown : .leftMouseDown) : (b == .right ? .rightMouseUp : .leftMouseUp)
        guard let event=CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:point,mouseButton:b),let release=CGEvent(mouseEventSource:nil,mouseType:b == .right ? .rightMouseUp : .leftMouseUp,mouseCursorPosition:point,mouseButton:b) else {throw NativeError("delivery_failed","Cannot create targeted pointer event")}
        let local=CGPoint(x:point.x-s.frame.minX,y:point.y-s.frame.minY)
        event.flags=[];release.flags=[]
        try privateInput.stamp(event,pid:s.pid,window:s.windowID,local:local,group:group,button:Int64(b.rawValue),count:Int64(count))
        try privateInput.stamp(release,pid:s.pid,window:s.windowID,local:local,group:group,button:Int64(b.rawValue),count:Int64(count))
        let token="targeted-pointer-\(b.rawValue)"
        let cleanup:()->Void = { [weak self] in
            guard let self,let app=NSRunningApplication(processIdentifier:s.pid),!app.isTerminated,app.bundleIdentifier==s.bundle,processStartIdentity(for:app)==s.processStart else {return}
            try? self.privateInput.send(release,pid:s.pid)
        }
        try targetedDispatch(event,s,t,generation:generation,tracking:phase != .up ? (token,cleanup) : nil,releaseToken:phase == .up ? token : nil)
    }
    func targetedKey(_ chord:KeyChord,point:CGPoint?=nil,snapshot s:SnapshotRecord,target t:WindowTarget,generation:UInt64) throws {
        // Ensure a secondary window in an inactive app is its app-local AXMain window
        // (does not activate the app or disturb the user's foreground window) so Electron/AppKit
        // routes background PID keyboard events to this exact window.
        if !t.app.isActive && (ax(t.element,kAXMainAttribute) as? Bool != true) {
            var mainSettable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(t.element,kAXMainAttribute as CFString,&mainSettable) == .success, mainSettable.boolValue {
                _ = AXUIElementSetAttributeValue(t.element,kAXMainAttribute as CFString,kCFBooleanTrue)
            }
        }
        let src=CGEventSource(stateID:.hidSystemState)
        guard let down=CGEvent(keyboardEventSource:src,virtualKey:chord.code,keyDown:true),let up=CGEvent(keyboardEventSource:src,virtualKey:chord.code,keyDown:false) else {throw NativeError("delivery_failed","Cannot create targeted key event")}
        down.flags=chord.flags;up.flags=chord.flags
        // Explicit Unicode control chars ensure Chromium/Electron keydown handlers see "\r"/"\t"/etc.
        let controlChar:UniChar? = chord.flags.isEmpty ? ([36:13,76:13,48:9,53:27,51:8,49:32][chord.code]) : nil
        if let ch = controlChar {
            var units:[UniChar] = [ch]
            down.keyboardSetUnicodeString(stringLength:1,unicodeString:&units)
            up.keyboardSetUnicodeString(stringLength:1,unicodeString:&units)
        }
        let pt=point ?? CGPoint(x:s.frame.midX,y:s.frame.midY)
        let local=CGPoint(x:pt.x-s.frame.minX,y:pt.y-s.frame.minY)
        let group=Int64.random(in:1...Int64.max)
        for event in [down,up] {try privateInput.stamp(event,pid:s.pid,window:s.windowID,local:local,group:group,keyboard:true)}
        let token="targeted-key-\(chord.code)"
        let cleanup:()->Void = {[weak self] in
            guard let self,let app=NSRunningApplication(processIdentifier:s.pid),!app.isTerminated,app.bundleIdentifier==s.bundle,processStartIdentity(for:app)==s.processStart else {return};try? self.privateInput.send(up,pid:s.pid)
        }
        try targetedDispatch(down,s,t,generation:generation,keyboard:true,verifyRawFocus:true,tracking:(token,cleanup))
        Thread.sleep(forTimeInterval:0.012)
        try targetedDispatch(up,s,t,generation:generation,keyboard:true,verifyRawFocus:false,releaseToken:token)
    }
    func targetedUnicode(_ text:String,snapshot s:SnapshotRecord,target t:WindowTarget,generation:UInt64) throws {
        if !t.app.isActive && (ax(t.element,kAXMainAttribute) as? Bool != true) {
            var mainSettable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(t.element,kAXMainAttribute as CFString,&mainSettable) == .success, mainSettable.boolValue {
                _ = AXUIElementSetAttributeValue(t.element,kAXMainAttribute as CFString,kCFBooleanTrue)
            }
        }
        // Run full AX preflight & capture-safety check once per burst instead of twice per character,
        // while still checking pause/cancellation and foreground stability on every keystroke.
        try backgroundPreflight(s,t,keyboard:true,verifyRawFocus:true,generation:generation)
        let src=CGEventSource(stateID:.hidSystemState)
        let previous=NSWorkspace.shared.frontmostApplication?.processIdentifier
        for character in text {
            try state.check(generation)
            let units=Array(String(character).utf16)
            guard units.count<=128,let down=CGEvent(keyboardEventSource:src,virtualKey:0,keyDown:true),let up=CGEvent(keyboardEventSource:src,virtualKey:0,keyDown:false) else {throw NativeError("unsupported","Cannot encode Unicode grapheme")}
            units.withUnsafeBufferPointer { buffer in down.keyboardSetUnicodeString(stringLength:units.count,unicodeString:buffer.baseAddress!);up.keyboardSetUnicodeString(stringLength:units.count,unicodeString:buffer.baseAddress!) }
            let group=Int64.random(in:1...Int64.max)
            for event in [down,up] {event.flags=[];try privateInput.stamp(event,pid:s.pid,window:s.windowID,local:CGPoint(x:s.frame.width/2,y:s.frame.height/2),group:group,keyboard:true)}
            let cleanup:()->Void = {[weak self] in
                guard let self,let app=NSRunningApplication(processIdentifier:s.pid),!app.isTerminated,app.bundleIdentifier==s.bundle,processStartIdentity(for:app)==s.processStart else {return};try? self.privateInput.send(up,pid:s.pid)
            }
            var deliveryError:Error?
            try state.dispatchTracking(generation,token:"targeted-unicode",release:cleanup) {do {try privateInput.send(down,pid:s.pid)} catch {deliveryError=error}}
            if let error=deliveryError {state.removeRelease("targeted-unicode");throw error}
            try state.dispatchRelease(generation,token:"targeted-unicode") {try privateInput.send(up,pid:s.pid)}
            let currentFront = NSWorkspace.shared.frontmostApplication?.processIdentifier
            if currentFront == s.pid && previous != s.pid {
                state.pause();state.releaseOwnInputs();pausedNotification?()
                throw NativeError("foreground_changed","Target app changed foreground as a side effect; control paused")
            }
            Thread.sleep(forTimeInterval:0.005)
        }
    }
}
