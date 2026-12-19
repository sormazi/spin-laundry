/**
 * Web app entry point: registers the PWA service worker and mounts React.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App';
import './styles.css';

// Registers /sw.js (Workbox precache + Web Push handlers) in production.
// In dev the service worker is intentionally disabled by vite-plugin-pwa.
registerSW({ immediate: true });

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root not found');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
