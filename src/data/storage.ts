import type { Archive } from './model'

const storeName = 'archives'

function openArchives() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('浏览器无法使用 IndexedDB，请导出文件留存。'))
      return
    }
    const request = indexedDB.open('go2w-lichtblick', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// Wait for the transaction itself to commit. A successful put request can still
// be rolled back by quota errors later in the transaction.
async function transact<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openArchives()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const request = run(tx.objectStore(storeName))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error ?? new Error('本地归档写入失败，请导出文件留存。'))
    })
  } finally {
    db.close()
  }
}

export async function saveArchive(a: Archive): Promise<void> {
  await transact('readwrite', (store) => store.put(a))
}

export async function deleteArchive(id: string): Promise<void> {
  await transact('readwrite', (store) => store.delete(id))
}

export async function listArchives(): Promise<Archive[]> {
  const archives = await transact<Archive[]>('readonly', (store) => store.getAll())
  return archives.sort((a, b) => b.created - a.created)
}
