import { describe, expect, it } from 'vitest';
import { CompositorClient, StaleResult } from '../../src/compositor/client';
import type { WorkerPort, WorkerRequest, WorkerResponse } from '../../src/compositor/protocol';

/** 可控的假 Worker：记录请求，按测试指令异步回包 */
class FakePort implements WorkerPort {
  requests: WorkerRequest[] = [];
  onMessage: ((msg: WorkerResponse) => void) | null = null;
  onError: ((err: Error) => void) | null = null;
  private loaded = new Set<string>();

  postMessage(msg: WorkerRequest): void {
    this.requests.push(msg);
    if (msg.type === 'load-sources') {
      for (const s of msg.sources) this.loaded.add(s.srcId);
      queueMicrotask(() => this.onMessage?.({ type: 'loaded', reqId: msg.reqId, srcIds: msg.sources.map((s) => s.srcId) }));
    }
  }

  terminate(): void {}

  hasLoaded(id: string): boolean {
    return this.loaded.has(id);
  }

  /** 手动按指定 epoch/revision 回一个合成包 */
  emitCompose(req: Extract<WorkerRequest, { type: 'compose' }>, epoch: number, revision: number, alpha: number): void {
    const bytes = new Uint8ClampedArray(4);
    bytes[3] = alpha;
    this.onMessage?.({
      type: 'compose',
      reqId: req.reqId,
      epoch,
      revision,
      result: {
        ok: true,
        bytes: bytes.buffer,
        presented: { x: 0, y: 0, w: 1, h: 1 },
        mode: 'full',
        tiles: 1,
        durationMs: 1,
      },
    });
  }

  lastCompose(): Extract<WorkerRequest, { type: 'compose' }> {
    const found = [...this.requests].reverse().find((r) => r.type === 'compose');
    if (!found || found.type !== 'compose') throw new Error('没有 compose 请求');
    return found;
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const layer = {
  id: 'l1',
  name: 'l1',
  srcId: 'src',
  srcName: 's.png',
  imgW: 1,
  imgH: 1,
  x: 0,
  y: 0,
  rotation: 0 as const,
  opacity: 1,
  visible: true,
};

describe('CompositorClient：版本守卫与会话', () => {
  it('未加载素材时合成请求前置失败（缺素材 id 列出）', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    await expect(client.compose(1, 1, 1, 1, [layer])).rejects.toMatchObject({
      missing: ['src'],
    });
  });

  it('收到与当前 epoch/revision 相同的包才 resolve', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    client.setCurrentGetter(() => ({ epoch: 1, revision: 3 }));
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.compose(1, 3, 1, 1, [layer]);
    await flush();
    const req = port.lastCompose();
    port.emitCompose(req, 1, 3, 200);
    const out = await p;
    expect(out.bytes[3]).toBe(200);
  });

  it('晚到的旧结果（revision 落后）被丢弃为 StaleResult', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    client.setCurrentGetter(() => ({ epoch: 1, revision: 5 }));
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.compose(1, 4, 1, 1, [layer]);
    await flush();
    const req = port.lastCompose();
    // 回包声称 revision 4，但客户端当前已到 5 → 丢弃
    port.emitCompose(req, 1, 4, 10);
    await expect(p).rejects.toBeInstanceOf(StaleResult);
  });

  it('epoch 变化（打开新工程）同样丢弃旧结果', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    let epoch = 2;
    client.setCurrentGetter(() => ({ epoch, revision: 1 }));
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.compose(2, 1, 1, 1, [layer]);
    await flush();
    const req = port.lastCompose();
    epoch = 3;
    port.emitCompose(req, 2, 1, 1);
    await expect(p).rejects.toBeInstanceOf(StaleResult);
  });

  it('回包 epoch 与请求不符时拒绝（防止串包）', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.compose(1, 1, 1, 1, [layer]);
    await flush();
    const req = port.lastCompose();
    port.emitCompose(req, 99, 1, 1);
    await expect(p).rejects.toBeInstanceOf(StaleResult);
  });

  it('loadSources 去重，重复调用不重复发送', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    expect(port.requests.filter((r) => r.type === 'load-sources')).toHaveLength(1);
    expect(client.hasSources([layer])).toBe(true);
  });

  it('Worker 报错时所有挂起请求一并失败', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.compose(1, 1, 1, 1, [layer]);
    await flush();
    port.onError?.(new Error('worker 崩溃'));
    await expect(p).rejects.toThrow('worker 崩溃');
  });
});

describe('CompositorClient：导出冻结不受后续编辑影响', () => {
  it('导出回包即使用户已继续编辑（revision 前进）也必须交付', async () => {
    const port = new FakePort();
    const client = new CompositorClient({ port });
    let rev = 7;
    client.setCurrentGetter(() => ({ epoch: 1, revision: rev }));
    await client.loadSources([{ srcId: 'src', width: 1, height: 1, data: new ArrayBuffer(4) }]);
    const p = client.exportImage(
      1,
      7,
      { canvasW: 1, canvasH: 1, layers: [layer], selectedId: null, crop: { x: 0, y: 0, w: 1, h: 1, confirmed: false }, regionDrafts: [], activeRegionId: null },
      { x: 0, y: 0, w: 1, h: 1, confirmed: false },
      'x.png',
    );
    await flush();
    const req = [...port.requests].reverse().find((r) => r.type === 'export') as Extract<WorkerRequest, { type: 'export' }>;
    rev = 9; // 用户在导出期间又编辑了两次
    const png = new Uint8Array([1, 2, 3, 4]);
    port.onMessage?.({
      type: 'export',
      reqId: req.reqId,
      epoch: 1,
      revision: 7,
      result: {
        ok: true,
        png: png.buffer,
        width: 1,
        height: 1,
        crop: { x: 0, y: 0, w: 1, h: 1 },
        durationMs: 1,
        check: {
          pngBytes: 4,
          redecoded: true,
          byteIdentical: true,
          opaquePixels: 1,
          transparentPixels: 0,
          partialPixels: 0,
          edgeTransparentPixels: 0,
          referenceMismatches: 0,
          firstMismatch: null,
          overlapPixels: 0,
          fullyTransparent: false,
        },
      },
    });
    const out = await p;
    expect(Array.from(out.png)).toEqual([1, 2, 3, 4]);
    expect(out.check.byteIdentical).toBe(true);
  });
});
