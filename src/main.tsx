import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initializeTheme, ThemeProvider } from "./theme";
import { SoundProvider } from "./sounds";
import "./styles.css";
initializeTheme();
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider><SoundProvider><App /></SoundProvider></ThemeProvider>
  </React.StrictMode>,
);
