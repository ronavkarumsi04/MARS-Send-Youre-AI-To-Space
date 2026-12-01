import { createDesktopUI, type DesktopHost } from "./desktop-ui";

createDesktopUI(globalThis as unknown as DesktopHost);
