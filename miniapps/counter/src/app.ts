import { Button, Text, View, defineApp, definePage, getLanguage, type ScopedStorage, type Language } from "../../sdk/index";

const translations = {
  en: { heading: "Tally counter", count: "Count", increment: "Add one", reset: "Reset", resetLabel: "Reset count", incrementLabel: "Increase count" },
  "zh-CN": { heading: "计数器", count: "计数", increment: "加一", reset: "重置", resetLabel: "重置计数", incrementLabel: "增加计数" },
} satisfies Record<Language, Record<string, string>>;

function renderCounter(storage: ScopedStorage): HTMLElement {
  const saved = Number(storage.get("count"));
  let count = Number.isSafeInteger(saved) && saved >= 0 ? saved : 0;
  const saveCount = () => storage.set("count", String(count));
  const language = getLanguage();
  const words = translations[language];
  const countOutput = Text({ children: String(count), as: "p", className: "count-value", testId: "count" });
  const countLabel = Text({ children: words.count, as: "span", className: "count-label" });
  const updateNumber = () => { countOutput.textContent = String(count); };
  const incrementButton = Button({
    children: words.increment,
    onClick: () => { count += 1; saveCount(); updateNumber(); },
    className: "primary",
    testId: "increment",
    ariaLabel: words.incrementLabel,
  });
  const resetButton = Button({
    children: words.reset,
    onClick: () => { count = 0; saveCount(); updateNumber(); },
    className: "secondary",
    testId: "reset",
    ariaLabel: words.resetLabel,
  });
  return View({
    className: "counter-card",
    children: [
      window.parent === window ? Text({ children: words.heading, as: "h1" }) : null,
      View({ className: "count-panel", children: [countLabel, countOutput] }),
      View({ className: "actions", children: [incrementButton, resetButton] }),
    ],
  });
}

export const counterApp = defineApp({
  id: "counter",
  initialPage: "home",
  pages: {
    home: definePage({
      title: { en: "Counter", "zh-CN": "计数器" },
      render: ({storage}) => renderCounter(storage),
    }),
  },
});
