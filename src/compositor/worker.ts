/**
 * Worker 适配层：把消息翻译成 ComposeCore 调用，结果回传（带 epoch/revision）。
 */
import type { WorkerRequest, WorkerResponse } from './protocol';
import { ComposeCore, MissingSourcesError } from './core';

const core = new ComposeCore();

function post(msg: WorkerResponse, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(msg, transfer);
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    switch (req.type) {
      case 'load-sources': {
        const srcIds = core.loadSources(req.sources);
        post({ type: 'loaded', reqId: req.reqId, srcIds });
        break;
      }
      case 'compose': {
        try {
          const r = core.compose(req.width, req.height, req.layers, req.mode);
          const bytes = r.bytes;
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
          post(
            {
              type: 'compose',
              reqId: req.reqId,
              epoch: req.epoch,
              revision: req.revision,
              result: {
                ok: true,
                bytes: buf,
                presented: r.presented,
                mode: r.mode,
                tiles: r.tiles,
                durationMs: r.durationMs,
              },
            },
            [buf],
          );
        } catch (err) {
          if (err instanceof MissingSourcesError) {
            post({
              type: 'compose',
              reqId: req.reqId,
              epoch: req.epoch,
              revision: req.revision,
              result: { ok: false, error: err.message, missing: err.missing },
            });
          } else {
            throw err;
          }
        }
        break;
      }
      case 'check': {
        const r = core.check(req.width, req.height, req.layers);
        post({ type: 'check', reqId: req.reqId, epoch: req.epoch, revision: req.revision, result: r });
        break;
      }
      case 'export': {
        const r = core.exportImage(req.doc, req.crop);
        const png = new Uint8Array(r.png.length);
        png.set(r.png);
        post(
          {
            type: 'export',
            reqId: req.reqId,
            epoch: req.epoch,
            revision: req.revision,
            result: {
              ok: true,
              png: png.buffer,
              width: r.width,
              height: r.height,
              crop: r.crop,
              check: r.check,
              durationMs: r.durationMs,
            },
          },
          [png.buffer],
        );
        break;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (req.type === 'compose') {
      post({
        type: 'compose',
        reqId: req.reqId,
        epoch: req.epoch,
        revision: req.revision,
        result: { ok: false, error: message, missing: err instanceof MissingSourcesError ? err.missing : undefined },
      });
    } else if (req.type === 'check') {
      post({
        type: 'check',
        reqId: req.reqId,
        epoch: req.epoch,
        revision: req.revision,
        result: { ok: false, error: message, missing: err instanceof MissingSourcesError ? err.missing : undefined },
      });
    } else if (req.type === 'export') {
      post({
        type: 'export',
        reqId: req.reqId,
        epoch: req.epoch,
        revision: req.revision,
        result: { ok: false, error: message, missing: err instanceof MissingSourcesError ? err.missing : undefined },
      });
    }
  }
};
