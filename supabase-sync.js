(() => {
  "use strict";

  const config = window.RELATION_SUPABASE || {};
  const listeners = new Set();
  let client = null;
  let cachedRow = null;
  let state = {
    configured: false,
    user: null,
    status: "local",
    message: "この端末に保存中",
  };

  function emit(patch = {}) {
    if ("user" in patch && patch.user?.id !== state.user?.id) cachedRow = null;
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener({ ...state }));
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function blankStore() {
    return { version: 1, records: {}, history: {} };
  }

  // Supabase may return the same record with a different order of fields.
  function sameRecord(left, right) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
      keys.every((key) => left[key] === right[key]);
  }

  function mergeStores(localInput, remoteInput) {
    const local = localInput && typeof localInput === "object" ? localInput : blankStore();
    const remote = remoteInput && typeof remoteInput === "object" ? remoteInput : blankStore();
    const records = { ...(remote.records || {}) };

    Object.entries(local.records || {}).forEach(([id, localRecord]) => {
      const remoteRecord = records[id];
      if (!remoteRecord || ((localRecord.lastSeen || 0) >= (remoteRecord.lastSeen || 0) &&
          !sameRecord(localRecord, remoteRecord))) {
        records[id] = localRecord;
      }
    });

    const history = { ...(remote.history || {}) };
    Object.entries(local.history || {}).forEach(([date, count]) => {
      history[date] = Math.max(Number(history[date]) || 0, Number(count) || 0);
    });

    return { version: 1, records, history };
  }

  async function init() {
    const key = config.publishableKey || config.anonKey;
    if (!config.url || !key || !window.supabase?.createClient) {
      emit({ configured: false, user: null, status: "local", message: "この端末に保存中" });
      return { ...state };
    }

    client = window.supabase.createClient(config.url, key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    emit({ configured: true, status: "checking", message: "ログイン状態を確認中" });

    const { data, error } = await client.auth.getSession();
    if (error) {
      emit({ user: null, status: "error", message: "ログイン状態を確認できません" });
    } else {
      const user = data.session?.user || null;
      emit({ user, status: user ? "ready" : "signed_out", message: user ? "同期できます" : "ログインすると同期できます" });
    }

    client.auth.onAuthStateChange((_event, session) => {
      const user = session?.user || null;
      emit({ user, status: user ? "ready" : "signed_out", message: user ? "同期できます" : "ログインすると同期できます" });
    });
    return { ...state };
  }

  async function signIn(email, password) {
    if (!client) throw new Error("Supabaseが設定されていません");
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data.user;
  }

  async function signUp(email, password) {
    if (!client) throw new Error("Supabaseが設定されていません");
    const { data, error } = await client.auth.signUp({ email, password });
    if (error) throw error;
    return { user: data.user, requiresConfirmation: !data.session };
  }

  async function signOut() {
    if (!client) return;
    const { error } = await client.auth.signOut();
    if (error) throw error;
    emit({ user: null, status: "signed_out", message: "ログアウトしました" });
  }

  async function readProgress(userId) {
    const cached = cachedRow;
    if (cached?.userId === userId) {
      const { data, error } = await client.from("user_progress")
        .select("updated_at").eq("user_id", userId).maybeSingle();
      if (error) throw error;
      if (!data) return null;
      if (data.updated_at === cached.updated_at) return cached;
    }

    const { data, error } = await client.from("user_progress")
      .select("progress, updated_at").eq("user_id", userId).maybeSingle();
    if (error) throw error;
    return data;
  }

  async function sync(localStore) {
    const local = clone(localStore || blankStore());
    const userId = state.user?.id;
    if (!client || !userId) return local;
    emit({ status: "syncing", message: "同期中…" });

    try {
      const remote = await readProgress(userId);
      if (state.user?.id !== userId) return local;
      const merged = mergeStores(local, remote?.progress);
      let updatedAt = remote?.updated_at;
      const previous = mergeStores(null, remote?.progress);
      if (JSON.stringify(merged) !== JSON.stringify(previous)) {
        // Only replace the version we read. A concurrent edit can be merged on retry.
        // Advance the version even when the device clock is behind another device.
        const nextTime = Math.max(Date.now(), updatedAt ? Date.parse(updatedAt) + 1 : 0);
        const values = { progress: merged, updated_at: new Date(nextTime).toISOString() };
        const table = client.from("user_progress");
        const write = remote
          ? table.update(values).eq("user_id", userId).eq("updated_at", updatedAt)
          : table.insert({ ...values, user_id: userId });
        const { data, error } = await write.select("updated_at").single();
        if (error) throw error;
        updatedAt = data.updated_at;
      }

      if (state.user?.id !== userId) return local;
      cachedRow = updatedAt ? { userId, updated_at: updatedAt, progress: clone(merged) } : null;
      emit({ status: "synced", message: "同期済み" });
      return merged;
    } catch (error) {
      if (state.user?.id !== userId) return local;
      const offline = !navigator.onLine || error?.message?.includes("Failed to fetch");
      emit({ status: offline ? "offline" : "error", message: offline ? "オフライン：端末に保存中" : "同期できませんでした" });
      throw error;
    }
  }

  function onStateChange(listener) {
    listeners.add(listener);
    listener({ ...state });
    return () => listeners.delete(listener);
  }

  window.RelationCloud = {
    init,
    signIn,
    signUp,
    signOut,
    sync,
    onStateChange,
    mergeStores,
    getState: () => ({ ...state }),
  };
})();
