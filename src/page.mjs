// This function runs only in the plugin's own AI Studio tab. It is serialized
// as a whole and has no closure. In particular, no login form is automated.
export function pageAction(origin, action, data = {}) {
  if (location.origin !== origin) {
    if (location.hostname === "ai.google.dev" && location.pathname.includes("available-regions")) {
      return { status: "unavailable" }
    }
    return { status: location.hostname === "accounts.google.com" ? "login" : "waiting" }
  }
  const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden"
  const find = selectors => {
    for (const selector of selectors) {
      const node = [...document.querySelectorAll(selector)].find(visible)
      if (node) return node
    }
  }
  const label = node => node ? ["data-model-id", "data-model", "aria-label", "title"]
    .map(attr => node.getAttribute(attr)).concat(node.innerText).filter(Boolean).join(" ").trim() : ""
  const disabled = node => node?.disabled || node?.getAttribute("aria-disabled") === "true" || node?.hasAttribute("disabled")
  const editor = find([
    "ms-prompt-input-wrapper textarea", "ms-prompt-input textarea", "ms-autosize-textarea textarea",
    "textarea[aria-label*='prompt' i]:not([aria-label*='system' i])",
    "textarea[placeholder*='prompt' i]:not([placeholder*='system' i])",
    "ms-prompt-input [contenteditable='true']", ".text-wrapper [contenteditable='true']",
    "main [contenteditable='true'][role='textbox']", "textarea[placeholder*='message' i]",
    "textarea[placeholder*='提示']", "textarea[aria-label*='提示']",
    "ms-playground textarea:not([aria-label*='system' i]):not([placeholder*='system' i])",
  ])
  const picker = find([
    "[data-test-ms-model-selector]", "ms-model-selector button", "ms-model-selector",
    "button[aria-label*='select model' i]", "button[aria-label*='choose model' i]",
    "button[aria-label*='选择模型']", "button.model-selector", ".model-selector",
    "button[data-model-id]:not([role='option']):not([aria-selected='false'])",
  ])
  const run = find([
    "ms-run-button button", "run-button button", "button.run-button", "button[aria-label^='Run' i]",
    "button[aria-label^='运行']", "button[aria-label*='Send prompt' i]", "button[aria-label*='发送']",
    "button[data-test-id='run-button']",
  ])
  const options = [...document.querySelectorAll('[role="option"],mat-option,ms-model-option,button[data-model-id],ms-model-card')]
    .filter(node => visible(node) && !disabled(node))
  const ids = text => text.toLowerCase().match(/\b(?:gemini|gemma)-[a-z0-9][a-z0-9._-]*[a-z0-9]\b/g) ?? []
  const matches = node => {
    const text = label(node)
    const tagged = ids(text)
    if (tagged.length) return tagged.includes(data.id)
    const normalized = s => s.toLowerCase().replace(/[^a-z0-9.]+/g, "")
    const name = normalized(data.name || "")
    if (name.length <= 4) return false
    // A Flash Lite card must never satisfy a request for Flash.
    return [node.innerText, node.getAttribute("aria-label"), node.title].filter(Boolean)
      .flatMap(s => s.split("\n")).some(s => normalized(s
        .replace(/^\s*(?:(?:select|choose|current) )?model\s*[:：]?\s*/i, "")
        .replace(/(?:expand_more|keyboard_arrow_down|arrow_drop_down)\s*$/i, "")) === name)
  }
  if (action === "open") {
    if (!picker || disabled(picker)) return false
    picker.click()
    return true
  }
  if (action === "choose") {
    const option = options.find(matches)
    if (option) option.click()
    return !!option
  }
  if (action === "fill") {
    if (!editor || disabled(editor)) return false
    editor.focus()
    if (editor instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, data.prompt)
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: data.prompt }))
    } else {
      const range = document.createRange()
      range.selectNodeContents(editor)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      if (!document.execCommand("insertText", false, data.prompt)) return false
    }
    return true
  }
  if (action === "run") {
    if (!run) return "missing"
    if (disabled(run) || /stop|停止/i.test(label(run))) return "waiting"
    run.click()
    return "clicked"
  }
  if (action === "reply") {
    const turns = [...document.querySelectorAll(
      ".chat-turn-container.model .turn-content, ms-chat-turn .model-response, [data-turn-role='model'], [data-message-author-role='model']",
    )].filter(visible)
    const turn = turns.at(-1)
    if (!turn) return { running: true }
    const excluded = ".thought,.thoughts,ms-thought-chunk,mat-expansion-panel,[data-thought],.thinking,[aria-hidden=true],button"
    const blocks = [...turn.querySelectorAll("ms-text-chunk,.model-response-text")].filter(n => visible(n) && !n.closest(excluded))
    const text = blocks.length ? blocks.filter(n => !blocks.some(b => b !== n && b.contains(n)))
      .map(n => n.innerText).join("") : !turn.querySelector(excluded) ? turn.innerText : ""
    return { running: !run || /stop|停止/i.test(label(run)), text }
  }
  const account = find([
    "a[href*='accounts.google.com/SignOutOptions']", "[aria-label*='Google Account' i]",
    "[aria-label*='Google 账号']", "[aria-label*='Google 帐号']", "[aria-label*='Google 帳戶']", "[data-email]",
  ])
  const email = (account?.getAttribute("data-email") ?? account?.getAttribute("aria-label") ?? "")
    .match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/)?.[0]
  const url = new URL(location.href)
  const authUser = url.pathname.match(/^\/u\/(\d+)\//)?.[1] ?? url.searchParams.get("authuser")
  return {
    status: editor ? "ready" : "waiting", email, authUser,
    selected: !!picker && !!data.id && matches(picker),
    picker: !!picker, label: label(picker).slice(0, 300),
    fromURL: url.searchParams.get("model"),
    options: [...new Set(options.flatMap(node => ids(label(node))))],
  }
}
