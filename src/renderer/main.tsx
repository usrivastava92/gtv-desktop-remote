import React from 'react';
import ReactDOM from 'react-dom/client';

import { sanitizeError } from '../shared/telemetry';

import App from './App';
import './styles.css';

// Observers never preventDefault or replace the application's error handling.
window.addEventListener('error', (event) => {
  try {
    void window.gtvRemote?.reportError(sanitizeError(event.error, 'renderer')).catch(() => {
      /* Reporting failure must not produce another error. */
    });
  } catch {
    /* Reporting is optional. */
  }
});
window.addEventListener('unhandledrejection', (event) => {
  try {
    void window.gtvRemote?.reportError(sanitizeError(event.reason, 'renderer')).catch(() => {
      /* Reporting failure must not produce another error. */
    });
  } catch {
    /* Reporting is optional. */
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
