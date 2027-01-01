import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Installed PWAs can otherwise sit on a stale bundle for days. Check for a
// new service worker on launch and whenever the app returns to foreground;
// autoUpdate activates it and reloads with the fresh build.
if ('serviceWorker' in navigator) {
  const checkForUpdate = () => {
    void navigator.serviceWorker
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => {});
  };
  checkForUpdate();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkForUpdate();
  });
}
