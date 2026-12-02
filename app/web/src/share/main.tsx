import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/open-sans';
import '@fontsource-variable/montserrat';
import { SharePage } from './SharePage';
import '../styles.css';

// The page behind a share link (/s/<token>). It needs no account and loads none of the signed-in app.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SharePage />
  </StrictMode>,
);
