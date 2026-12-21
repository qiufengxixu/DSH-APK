/**
 * quote.ts —— 「引用」拼进输入框的规则。
 *
 * 网页端选中一段话点「引用」，会把选中的文本以 `> ` 前缀放进输入框；手机上
 * 选中助手消息 / 自己发的消息走同一套系统选择菜单（见 QuotableMessage），
 * 每条消息的操作行也有「引用这条消息」。这里只负责**怎么拼**，纯函数可测。
 */

/** 每行加 `> `；空行保留成 `>`（Markdown 的引用空行）。 */
export function quoteBlock(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : '> ' + line))
    .join('\n');
}

/**
 * 把一段引用接到草稿末尾：
 * - 草稿为空时只留引用；
 * - 已有内容时用一个空行隔开；
 * - 末尾补一个空行，光标落在引用下面，接着就能写自己的话。
 * 空白引用不改草稿（避免只多了几个空行）。
 */
export function appendQuote(draft: string, text: string): string {
  const value = text.replace(/\r\n?/g, '\n').trim();
  if (value.length === 0) return draft;
  const head = draft.trimEnd();
  const block = quoteBlock(value);
  return (head.length > 0 ? head + '\n\n' + block : block) + '\n\n';
}
