export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
/** MCP Apps' own name for a page that adds a message. Here it only fills the message box. */
export const ADD_MESSAGE_METHOD = "ui/message";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "t3/notifications/shortcuts";
export const KEY_DOWN_METHOD = "t3/notifications/keydown";
export const OPEN_IMAGE_METHOD = "t3/notifications/open-image";

export const THEME_FRAGMENT_KEY = "t3-theme";

export const PAGE_WIDTH_META_ID = "t3-page-width";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";

export const INERT_LINKS_FRAGMENT_KEY = "t3-inert-links";

export const FILE_PREVIEW_SCROLL_METHOD = "t3/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "t3/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "t3/notifications/file-preview-scroll-restored";
export const SELECTION_METHOD = "t3/notifications/selection";
/** The host asks a page to mark words and go to one of their places; the page says where that is. */
export const FIND_METHOD = "t3/find";
export const FOUND_METHOD = "t3/notifications/found";
