import React from "react";
import ReactDOM from "react-dom/client";
const App = React.lazy(() => new URLSearchParams(location.search).has("liteapps")
  ? import("./LiteAppManager") : import("./App"));
import "./styles.css";
import "./workspace.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <React.Suspense fallback={null}><App /></React.Suspense>
  </React.StrictMode>,
);
