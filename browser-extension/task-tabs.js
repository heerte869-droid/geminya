// Manage dedicated Chrome tab groups ("星光指针 · AGY") for background task tabs.
const GROUP_COLOR = 'purple';

export async function groupNewTab(owner, tab, valid) {
  if (!chrome.tabGroups || !chrome.tabs?.group) return;
  if (!valid()) return;
  const member = owner.members.find((m) => m.id === tab.id);
  const existingGroup = owner.members.find(
    (m) => m.groupId != null && m.windowId === tab.windowId
  )?.groupId;

  let groupId;
  try {
    if (existingGroup != null) {
      groupId = await chrome.tabs.group({ groupId: existingGroup, tabIds: [tab.id] });
    } else {
      groupId = await chrome.tabs.group({
        createProperties: { windowId: tab.windowId },
        tabIds: [tab.id],
      });
      await chrome.tabGroups.update(groupId, {
        title: owner.groupTitle || 'Geminya',
        color: GROUP_COLOR,
      });
    }
    if (member) {
      member.groupId = groupId;
      member.windowId = tab.windowId;
    }
  } catch {
    // Tab groups may be unsupported in some Chrome builds/windows; continue gracefully.
  }
}

export async function releaseGroups(members = []) {
  if (!chrome.tabs?.ungroup) return;
  const ids = members.filter((m) => m.groupId != null).map((m) => m.id);
  if (!ids.length) return;
  await Promise.allSettled(ids.map((id) => chrome.tabs.ungroup(id)));
}
