import * as vscode from 'vscode';

import { conversationsInOwnGroup } from '../config';

/**
 * A fresh conversation owns its group, rather than becoming another tab. With
 * `threavia.conversations.ownGroup` off, it is a tab of the active group.
 */
export async function newConversationGroup(): Promise<vscode.ViewColumn> {
  if (!conversationsInOwnGroup()) return vscode.window.tabGroups.activeTabGroup.viewColumn;
  if (vscode.window.tabGroups.activeTabGroup.tabs.length) {
    await vscode.commands.executeCommand('workbench.action.newGroupRight');
  }
  return vscode.window.tabGroups.activeTabGroup.viewColumn;
}

/** Also applies to restored conversations and conversations moved by the user. */
export async function protectConversationGroup(panel: vscode.WebviewPanel): Promise<void> {
  if (!conversationsInOwnGroup()) return;
  if (!panel.active || panel.viewColumn !== vscode.window.tabGroups.activeTabGroup.viewColumn) return;
  if (vscode.window.tabGroups.activeTabGroup.tabs.length > 1) {
    const column = await newConversationGroup();
    panel.reveal(column);
  }
  // Lock after opening: VS Code routes new editors away from an empty locked
  // group. Never toggle, since revealing a conversation must not unlock it.
  await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
}

/**
 * Explicit editor destinations must avoid every conversation's locked group.
 * Conversations kept as tabs leave files, diffs and previews as tabs too.
 */
export async function documentGroup(conversationColumns: ReadonlySet<vscode.ViewColumn>): Promise<vscode.ViewColumn> {
  if (!conversationsInOwnGroup()) return vscode.window.tabGroups.activeTabGroup.viewColumn;
  const available = vscode.window.tabGroups.all.find((group) => !conversationColumns.has(group.viewColumn));
  if (available) return available.viewColumn;
  await vscode.commands.executeCommand('workbench.action.newGroupRight');
  return vscode.window.tabGroups.activeTabGroup.viewColumn;
}
