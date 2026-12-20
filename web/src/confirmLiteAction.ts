/** WebView2 can suppress native confirm dialogs. Keep approval in the trusted host. */
export function confirmLiteAction(message: string): Promise<boolean> {
  if (document.querySelector("dialog.lite-confirm")) return Promise.resolve(false);
  return new Promise(resolve => {
    const zh = document.documentElement.lang.startsWith("zh");
    const dialog = document.createElement("dialog");
    dialog.className = "lite-confirm";
    const [title, ...detail] = message.split("\n");
    const heading = document.createElement("strong");
    heading.id = "lite-confirm-title";
    heading.textContent = title;
    dialog.setAttribute("aria-labelledby", heading.id);
    const content = document.createElement("p");
    content.textContent = detail.join("\n").trim();
    const actions = document.createElement("footer");
    const cancel = document.createElement("button");
    const allow = document.createElement("button");
    cancel.textContent = zh ? "取消" : "Cancel";
    allow.textContent = zh ? "继续" : "Continue";
    cancel.onclick = () => dialog.close();
    allow.onclick = () => dialog.close("yes");
    actions.append(cancel, allow);
    dialog.append(heading, content, actions);
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === "yes");
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
