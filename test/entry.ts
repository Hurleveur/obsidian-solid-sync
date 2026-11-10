export * from '../src/sync';
export * from '../src/solid';
export * from '../src/share';
export * from '../src/team';
export { DEFAULT_SETTINGS, folderNote, migrateSettings, SolidSyncSettingTab, syncIntervalMs } from '../src/settings';
// The stub's Modal records what opens; re-exported so tests share its instance.
export { Modal, Notice } from 'obsidian';
export { default as SolidSyncPlugin } from '../src/main';
