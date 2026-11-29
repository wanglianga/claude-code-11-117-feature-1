/**
 * IndexedDB 持久化：原始素材字节（非预乘 RGBA）与工程快照。
 * 不依赖网络；所有数据留在本机浏览器内。
 */
import type { DocState, ProjectMeta, SourceMeta } from '../model/types';

const DB_NAME = 'pixel-lab';
const DB_VERSION = 1;
const STORE_SOURCES = 'sources';
const STORE_META = 'meta';

export interface StoredSource extends SourceMeta {
  /** 原始非预乘 RGBA */
  data: ArrayBuffer;
  /** 原始 PNG 字节（只读留存，便于导出素材核对） */
  png: ArrayBuffer;
}

export interface StoredProject {
  key: 'project';
  meta: ProjectMeta;
  history: {
    past: Array<{ doc: DocState; label: string }>;
    future: Array<{ doc: DocState; label: string }>;
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SOURCES)) {
        db.createObjectStore(STORE_SOURCES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
  });
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB 请求失败'));
  });
}

export async function putSource(src: StoredSource): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_SOURCES, 'readwrite');
    tx.objectStore(STORE_SOURCES).put(src);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function getSource(id: string): Promise<StoredSource | undefined> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_SOURCES, 'readonly');
    return await request(tx.objectStore(STORE_SOURCES).get(id) as IDBRequest<StoredSource | undefined>);
  } finally {
    db.close();
  }
}

export async function getAllSources(): Promise<StoredSource[]> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_SOURCES, 'readonly');
    return await request(tx.objectStore(STORE_SOURCES).getAll() as IDBRequest<StoredSource[]>);
  } finally {
    db.close();
  }
}

export async function listSourceMeta(): Promise<SourceMeta[]> {
  const all = await getAllSources();
  return all.map((s) => ({ id: s.id, name: s.name, w: s.w, h: s.h, createdAt: s.createdAt }));
}

export async function deleteSource(id: string): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_SOURCES, 'readwrite');
    tx.objectStore(STORE_SOURCES).delete(id);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function putProject(p: StoredProject): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put(p);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function getProject(): Promise<StoredProject | undefined> {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE_META, 'readonly');
    return await request(tx.objectStore(STORE_META).get('project') as IDBRequest<StoredProject | undefined>);
  } finally {
    db.close();
  }
}

export async function clearAll(): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction([STORE_SOURCES, STORE_META], 'readwrite');
    tx.objectStore(STORE_SOURCES).clear();
    tx.objectStore(STORE_META).clear();
    await txDone(tx);
  } finally {
    db.close();
  }
}

export function isIdbAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined';
  } catch {
    return false;
  }
}
