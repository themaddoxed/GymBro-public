import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const examples = JSON.parse(
  readFileSync(new URL('../fixtures/set-recovery.json', import.meta.url), 'utf8'),
);
const { initial, confirmation, saveAt, plannedRestMs, committed, retryAt } = examples;

// Only completion publishes the staged snapshot. These examples model the
// storage boundary without a browser or an IndexedDB shim.
function confirmSet(store, command, now, checkpoint = () => {}) {
  const draft = structuredClone(store.snapshot);
  const previous = draft.sets.find((set) => set.id === command.id);
  if (previous) {
    return previous.ordinal === command.ordinal && previous.actualReps === command.actualReps
      ? 'already-saved'
      : 'conflict';
  }

  const { session } = draft;
  if (session.status !== 'active' || session.phase !== 'set' ||
      session.currentSetId !== command.id || session.revision !== command.expectedRevision) {
    return 'conflict';
  }

  draft.sets.push({
    id: command.id,
    ordinal: command.ordinal,
    actualReps: command.actualReps,
    savedAt: now,
  });
  checkpoint('set');

  draft.session = { ...session, phase: 'rest', revision: session.revision + 1 };
  checkpoint('session');

  draft.timer = { restStartedAt: now, restEndsAt: now + plannedRestMs };
  checkpoint('timer');
  checkpoint('before-complete');

  store.snapshot = draft;
  return 'saved';
}

class SaveError extends Error {}

function submit(store, form, now, { checkpoint, loseConfirmation = false } = {}) {
  form.message = null;
  form.success = false;
  try {
    const result = confirmSet(store, form.input, now, checkpoint);
    if (loseConfirmation) throw new SaveError('lost confirmation');
    if (result === 'conflict') {
      form.message = 'Проверьте текущее состояние тренировки';
      return result;
    }
    form.success = true;
    form.input = null;
    return result;
  } catch (error) {
    if (!(error instanceof SaveError)) throw error;
    form.message = 'Не удалось сохранить';
    return 'unconfirmed';
  }
}

function openSession(store, now) {
  const { sets, session, timer } = structuredClone(store.snapshot);
  const remainingMs = session.phase === 'rest' ? Math.max(0, timer.restEndsAt - now) : null;
  return {
    sets,
    phase: session.phase,
    remainingMs,
    message: remainingMs === 0 ? 'Можно начинать' : null,
  };
}

function newStore(snapshot = initial) {
  return { snapshot: structuredClone(snapshot) };
}

test('Подход и отдых восстанавливаются после фиксации до запуска таймера', () => {
  const store = newStore();
  assert.equal(confirmSet(store, confirmation, saveAt), 'saved');
  assert.deepEqual(store.snapshot, committed);

  for (const { now, remainingMs, message } of examples.reopen) {
    const view = openSession(store, now);
    assert.deepEqual(view, { sets: committed.sets, phase: 'rest', remainingMs, message });
    assert.equal(view.sets.filter((set) => set.ordinal === 3).length, 1);
    assert.equal(view.sets.some((set) => set.ordinal === 4), false);
    assert.deepEqual(store.snapshot, committed);
  }
});

for (const point of ['set', 'session', 'timer', 'before-complete']) {
  const failure = point === 'before-complete' ? 'Отмена до complete' : `Ошибка запроса ${point}`;
  test(`${failure} сохраняет ввод и позволяет повторить запись`, () => {
    const store = newStore();
    const form = { input: structuredClone(confirmation) };

    const result = submit(store, form, saveAt, {
      checkpoint(stage) {
        assert.deepEqual(store.snapshot, initial);
        assert.equal(form.success, false);
        assert.deepEqual(form.input, confirmation);
        if (stage === point) throw new SaveError(point);
      },
    });
    assert.equal(result, 'unconfirmed');
    assert.deepEqual(form, {
      input: confirmation,
      success: false,
      message: 'Не удалось сохранить',
    });
    assert.deepEqual(store.snapshot, initial);

    assert.equal(submit(store, form, retryAt), 'saved');
    assert.deepEqual(store.snapshot, {
      sets: [...initial.sets, { ...committed.sets[2], savedAt: retryAt }],
      session: committed.session,
      timer: { restStartedAt: retryAt, restEndsAt: examples.retryRestEndsAt },
    });
    assert.equal(form.success, true);
    assert.equal(form.input, null);
  });
}

test('После потери подтверждения повтор сохраняет исходный срок отдыха', () => {
  const store = newStore();
  const form = { input: structuredClone(confirmation) };

  assert.equal(submit(store, form, saveAt, { loseConfirmation: true }), 'unconfirmed');
  assert.deepEqual(form, {
    input: confirmation,
    success: false,
    message: 'Не удалось сохранить',
  });
  assert.deepEqual(store.snapshot, committed);
  const snapshot = store.snapshot;

  assert.equal(submit(store, form, retryAt), 'already-saved');
  assert.equal(form.success, true);
  assert.equal(form.input, null);
  assert.equal(store.snapshot, snapshot);
  assert.deepEqual(store.snapshot, committed);
});

test('Повтор уже сохранённого подхода оставляет более новую фазу сессии', () => {
  const advanced = { ...committed, session: examples.advancedSession, timer: null };
  const store = newStore(advanced);
  const form = { input: structuredClone(confirmation) };
  const snapshot = store.snapshot;

  assert.equal(submit(store, form, retryAt), 'already-saved');
  assert.equal(store.snapshot, snapshot);
  assert.deepEqual(store.snapshot, advanced);
  assert.deepEqual(openSession(store, retryAt), {
    sets: committed.sets,
    phase: 'set',
    remainingMs: null,
    message: null,
  });
});

test('Устаревшая версия отклоняется, даже если фаза и ожидаемый подход совпали', () => {
  const newer = { ...initial, session: { ...initial.session, revision: 8 } };
  const store = newStore(newer);
  const form = { input: structuredClone(confirmation) };
  const snapshot = store.snapshot;

  assert.equal(submit(store, form, retryAt), 'conflict');
  assert.deepEqual(form, {
    input: confirmation,
    success: false,
    message: 'Проверьте текущее состояние тренировки',
  });
  assert.equal(store.snapshot, snapshot);
  assert.deepEqual(store.snapshot, newer);
});

test('Повтор с другим результатом не перезаписывает подтверждённый подход', () => {
  const store = newStore(committed);
  const changed = { ...confirmation, actualReps: 1 };
  const form = { input: changed };
  const snapshot = store.snapshot;

  assert.equal(submit(store, form, retryAt), 'conflict');
  assert.equal(form.success, false);
  assert.deepEqual(form.input, changed);
  assert.equal(store.snapshot, snapshot);
  assert.deepEqual(store.snapshot, committed);
});
