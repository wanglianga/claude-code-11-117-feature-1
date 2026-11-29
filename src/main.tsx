import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useStudio } from './state/useStudio';
import { App } from './ui/App';
import './ui/styles.css';

function Root() {
  const studio = useStudio();
  const [zoom, setZoom] = useState(8);
  return <App studio={studio} zoom={zoom} setZoom={setZoom} />;
}

const el = document.getElementById('root');
if (!el) throw new Error('缺少 #root 挂载点');
createRoot(el).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
