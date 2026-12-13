import { mountApp } from "../../sdk/index";
import { counterApp } from "./app";

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("Counter app root is missing");
mountApp(counterApp, { root });
