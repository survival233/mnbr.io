/** Whoever has one of these links can act for its owner, so logs and chat history never keep them. */
export const hidePrivateLinks = (text: string) => text.replace(/\/t\/[\w-]{20,}/g, "/t/(private link)");
