export const PENDING_DB_NAME = 'timed.web.commands.v1';
const STORE = 'pending';

// One unresolved command per account and household, including across tabs.
export function createPendingInventoryStore(indexedDB = globalThis.indexedDB) {
  let opened;
  function open() {
    if (!opened) {
      opened = new Promise((resolve, reject) => {
        const request = indexedDB.open(PENDING_DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => {
            database.close();
            opened = undefined;
          };
          resolve(database);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('Pending inventory storage is blocked'));
      }).catch((error) => {
        opened = undefined;
        throw error;
      });
    }
    return opened;
  }

  async function access(key, update) {
    const database = await open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, update ? 'readwrite' : 'readonly');
      const store = transaction.objectStore(STORE);
      const request = store.get(key);
      let result;
      request.onsuccess = () => {
        const existing = request.result ?? null;
        result = update ? update(store, existing) : existing;
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error || new Error('Pending inventory transaction aborted'));
    });
  }

  return {
    get: (key) => access(key),
    reserve: (key, command) => access(key, (store, existing) => {
      if (existing !== null) return false;
      store.add(command, key);
      return true;
    }),
    settle: (key, commandId) => access(key, (store, existing) => {
      if (existing?.command_id === commandId) store.delete(key);
    })
  };
}
