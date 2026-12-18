import '../../studio/src/zodWithoutEval.ts'
import '@fontsource-variable/albert-sans'
import '@fontsource-variable/source-serif-4/standard.css'
import '@fontsource-variable/source-serif-4/standard-italic.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import '../../studio/src/index.css'
import { createRoot } from 'react-dom/client'
import { setDefaultBatchApiForbidden } from '../../studio/src/batchApi'
import { setDefaultDurableApiForbidden } from '../../studio/src/durableApi'
import { setDefaultProjectApiForbidden } from '../../studio/src/projectApi'
import { setDefaultProviderConfigApiForbidden } from '../../studio/src/providerConfigApi'
import App from './App.tsx'
import ErrorBoundary from './ErrorBoundary.tsx'

setDefaultDurableApiForbidden(true)
setDefaultBatchApiForbidden(true)
setDefaultProjectApiForbidden(true)
setDefaultProviderConfigApiForbidden(true)

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
)
