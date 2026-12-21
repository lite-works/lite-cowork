/** One native focus boundary, including when opened above the format picker. */
export function confirmAction(question: string, action: string, cancel: string): Promise<boolean> {
  if (document.querySelector(".confirm-action[open]")) return Promise.resolve(false);
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "confirm-action";
    dialog.setAttribute("aria-labelledby", "confirm-question");
    const title = document.createElement("h2");
    title.id = "confirm-question";
    title.textContent = question;
    const actions = document.createElement("footer");
    for (const [label, value] of [[cancel, "cancel"], [action, "confirm"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = value === "cancel" ? "secondary-button" : "primary-button";
      button.dataset.testid = value + "-action";
      button.textContent = label;
      button.addEventListener("click", () => dialog.close(value));
      actions.append(button);
    }
    dialog.append(title, actions);
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "confirm");
    }, {once: true});
    dialog.addEventListener("keydown", event => event.stopPropagation());
    document.body.append(dialog);
    dialog.showModal();
  });
}
