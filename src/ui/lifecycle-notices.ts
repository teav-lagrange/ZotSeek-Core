import { showQuickNotification } from '../utils/stable-progress';

declare const Services: { locale?: { appLocaleAsBCP47?: string } };

// These notices can run after Zotero unregisters the add-on's Fluent source.
const notices = {
  en: {
    waiting: 'ZotSeek is finishing work on the index. Leave the add-on enabled and wait for its menus to return.',
    blocked: 'ZotSeek could not verify that its index was released. Restart Zotero before using ZotSeek again.',
    preferences: 'Some ZotSeek preferences could not be cleared. Restart Zotero and check the ZotSeek preferences before sharing this profile.',
    files: 'ZotSeek could not finish removing its index files. Quit Zotero before checking or backing up the files. Keep any files whose ownership is unclear.',
  },
  fr: {
    waiting: 'ZotSeek termine les opérations sur l’index. Laissez le module activé et attendez le retour de ses menus.',
    blocked: 'ZotSeek n’a pas pu vérifier que son index a été libéré. Redémarrez Zotero avant de réutiliser ZotSeek.',
    preferences: 'Certains réglages de ZotSeek n’ont pas pu être effacés. Redémarrez Zotero et vérifiez les réglages de ZotSeek avant de partager ce profil.',
    files: 'ZotSeek n’a pas pu terminer la suppression de ses fichiers d’index. Quittez Zotero avant de vérifier ou de sauvegarder les fichiers. Conservez ceux dont l’origine est incertaine.',
  },
  zh: {
    waiting: 'ZotSeek 正在完成索引操作。请保持插件启用并等待菜单恢复。',
    blocked: 'ZotSeek 无法确认索引已释放。请重启 Zotero 后再使用 ZotSeek。',
    preferences: '无法清除部分 ZotSeek 首选项。请重启 Zotero，并在共享此配置文件前检查 ZotSeek 首选项。',
    files: 'ZotSeek 未能完成索引文件的清理。请退出 Zotero 后再检查或备份文件，并保留归属不明确的文件。',
  },
};

export function showLifecycleNotice(kind: keyof typeof notices.en): void {
  const locale = typeof Services === 'undefined' ? undefined : Services.locale?.appLocaleAsBCP47?.split('-')[0];
  const messages = locale === 'fr' || locale === 'zh' ? notices[locale] : notices.en;
  showQuickNotification(messages[kind], kind === 'waiting' ? 'default' : 'fail', 12000);
}
