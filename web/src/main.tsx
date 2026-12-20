import { render } from "preact";
import "./styles.css";
import { App } from "./app/App";
import { initSidebar } from "./app/chrome";
import { installRoute } from "./app/route";
import { takeSetupToken } from "./app/state";
import { initTheme } from "./views/theme";

// A setup address carries its one-time token in the fragment, which browsers never send. Take it
// and remove it from the address bar before anything else runs (web-pair.md part 1).
const setupToken = takeSetupToken(location, history);

initTheme();
initSidebar();
// After the setup token is gone: the address now holds only a route (RD1).
installRoute();

const app = document.getElementById("app");
if (app === null) {
  throw new Error("missing #app element");
}
render(<App setupToken={setupToken} />, app);
