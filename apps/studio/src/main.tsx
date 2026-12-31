// First, so Zod is configured before any module that builds a schema is evaluated.
import './zodWithoutEval.ts'
import '@fontsource-variable/albert-sans'
import '@fontsource-variable/source-serif-4/standard.css'
import '@fontsource-variable/source-serif-4/standard-italic.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import AuthApplication from './auth/AuthApplication.tsx'
import './index.css'
import 'pdfjs-dist/web/pdf_viewer.css'
import './pdf-viewer.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthApplication />
  </StrictMode>,
)
