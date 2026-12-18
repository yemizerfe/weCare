'use strict';

// Run the API against the in-memory store: no MongoDB needed.
process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.JWT_SECRET = 'test-secret-that-is-longer-than-thirty-two-characters';

const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../server');

let server;
let baseUrl;

const state = {};

async function request(method, path, { body, cookie } = {}) {
    const headers = {};
    if (body) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;

    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let json = null;
    if (text) {
        try { json = JSON.parse(text); } catch { json = null; }
    }

    const setCookie = response.headers.get('set-cookie');
    return { status: response.status, body: json, cookie: setCookie ? setCookie.split(';')[0] : null };
}

function todayKey() {
    return new Date().toISOString().slice(0, 10);
}

test.before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('health check reports the in-memory database', async () => {
    const { status, body } = await request('GET', '/api/health');
    assert.equal(status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.database, 'in-memory');
});

test('signup rejects invalid input with a readable message', async () => {
    const { status, body } = await request('POST', '/api/auth/signup', {
        body: { fullname: 'A', email: 'not-an-email', password: 'short', role: 'visitor' },
    });
    assert.equal(status, 400);
    assert.match(body.message, /name/i);
});

test('a caregiver can sign up and receives a session cookie and code', async () => {
    const { status, body, cookie } = await request('POST', '/api/auth/signup', {
        body: { fullname: 'Marta Care', email: 'Marta@Example.com', password: 'password123', role: 'caregiver' },
    });
    assert.equal(status, 201);
    assert.ok(cookie && cookie.startsWith('authToken='));
    assert.equal(body.user.email, 'marta@example.com');
    assert.match(body.user.caregiverCode, /^[A-F0-9]{10}$/);
    state.caregiverCookie = cookie;
    state.caregiverCode = body.user.caregiverCode;
});

test('signing up with the same email is rejected with 409', async () => {
    const { status } = await request('POST', '/api/auth/signup', {
        body: { fullname: 'Marta Again', email: 'marta@example.com', password: 'password123', role: 'caregiver' },
    });
    assert.equal(status, 409);
});

test('a patient can sign up with a caregiver code and is linked', async () => {
    const { status, body, cookie } = await request('POST', '/api/auth/signup', {
        body: {
            fullname: 'Abebe Patient',
            email: 'abebe@example.com',
            password: 'password123',
            role: 'patient',
            caregiverCode: state.caregiverCode,
        },
    });
    assert.equal(status, 201);
    assert.equal(body.user.linkedCaregiver.fullname, 'Marta Care');
    assert.equal(body.user.profile.preferredName, '');
    state.patientCookie = cookie;
});

test('an unknown caregiver code is rejected with 404', async () => {
    const { status } = await request('POST', '/api/auth/signup', {
        body: { fullname: 'Other Patient', email: 'other@example.com', password: 'password123', role: 'patient', caregiverCode: 'AAAAAAAAAA' },
    });
    assert.equal(status, 404);
});

test('signin checks the password and account type', async () => {
    const wrongPassword = await request('POST', '/api/auth/signin', {
        body: { email: 'marta@example.com', password: 'wrong-password', role: 'caregiver' },
    });
    assert.equal(wrongPassword.status, 401);

    const wrongRole = await request('POST', '/api/auth/signin', {
        body: { email: 'marta@example.com', password: 'password123', role: 'patient' },
    });
    assert.equal(wrongRole.status, 401);

    const ok = await request('POST', '/api/auth/signin', {
        body: { email: 'marta@example.com', password: 'password123', role: 'caregiver' },
    });
    assert.equal(ok.status, 200);
    assert.ok(ok.cookie && ok.cookie.startsWith('authToken='));
});

test('protected routes reject requests without a session', async () => {
    const { status } = await request('GET', '/api/auth/me');
    assert.equal(status, 401);
});

test('/api/auth/me returns the signed-in user and never the password hash', async () => {
    const { status, body } = await request('GET', '/api/auth/me', { cookie: state.patientCookie });
    assert.equal(status, 200);
    assert.equal(body.user.fullname, 'Abebe Patient');
    assert.equal(body.user.password, undefined);
    assert.equal(body.user.linkedCaregiver.fullname, 'Marta Care');
});

test('role checks stop a patient from creating a reminder', async () => {
    const { status } = await request('POST', '/api/reminders', {
        cookie: state.patientCookie,
        body: { time: '08:00', reminder: 'Take medicine' },
    });
    assert.equal(status, 403);
});

test('a caregiver can create a reminder and the linked patient can read it', async () => {
    const invalid = await request('POST', '/api/reminders', {
        cookie: state.caregiverCookie,
        body: { time: '25:00', reminder: '' },
    });
    assert.equal(invalid.status, 400);

    const created = await request('POST', '/api/reminders', {
        cookie: state.caregiverCookie,
        body: { time: '08:30', reminder: 'Take medicine after breakfast' },
    });
    assert.equal(created.status, 201);
    state.reminderId = created.body._id;

    const list = await request('GET', '/api/reminders', { cookie: state.patientCookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].reminder, 'Take medicine after breakfast');
});

test('routines can be completed step by step for today only', async () => {
    const task = await request('POST', '/api/tasks', {
        cookie: state.caregiverCookie,
        body: { title: 'Morning routine', tasks: 'Brush teeth\nTake medicine' },
    });
    assert.equal(task.status, 201);
    const taskId = task.body._id;

    const badItem = await request('POST', '/api/checkins', {
        cookie: state.patientCookie,
        body: { dateKey: todayKey(), itemId: `routine:${taskId}:9`, done: true },
    });
    assert.equal(badItem.status, 404);

    const badDate = await request('POST', '/api/checkins', {
        cookie: state.patientCookie,
        body: { dateKey: '2020-01-01', itemId: `routine:${taskId}:0`, done: true },
    });
    assert.equal(badDate.status, 400);

    const itemId = `routine:${taskId}:0`;
    const done = await request('POST', '/api/checkins', {
        cookie: state.patientCookie,
        body: { dateKey: todayKey(), itemId, done: true },
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.done, true);

    const checkins = await request('GET', `/api/checkins?date=${todayKey()}`, { cookie: state.patientCookie });
    assert.equal(checkins.status, 200);
    assert.ok(checkins.body.completed.includes(itemId));

    const caregiverView = await request('GET', `/api/checkins?date=${todayKey()}`, { cookie: state.caregiverCookie });
    assert.equal(caregiverView.status, 200);
    assert.ok(caregiverView.body[0].completed.includes(itemId));

    const cleared = await request('POST', '/api/checkins', {
        cookie: state.patientCookie,
        body: { dateKey: todayKey(), itemId, done: false },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.done, false);
});

test('care notes validate their category and are shared with the patient', async () => {
    const invalid = await request('POST', '/api/care-notes', {
        cookie: state.caregiverCookie,
        body: { title: 'Evening', note: 'Slept well', category: 'unknown' },
    });
    assert.equal(invalid.status, 400);

    const created = await request('POST', '/api/care-notes', {
        cookie: state.caregiverCookie,
        body: { title: 'Evening', note: 'Slept well after dinner', category: 'handoff' },
    });
    assert.equal(created.status, 201);

    const list = await request('GET', '/api/care-notes', { cookie: state.patientCookie });
    assert.equal(list.status, 200);
    assert.equal(list.body[0].title, 'Evening');
});

test('location sharing is patient-controlled and validated', async () => {
    const badCoords = await request('POST', '/api/location', {
        cookie: state.patientCookie,
        body: { latitude: 200, longitude: 0 },
    });
    assert.equal(badCoords.status, 400);

    const shared = await request('POST', '/api/location', {
        cookie: state.patientCookie,
        body: { latitude: 10.3354, longitude: 37.7822 },
    });
    assert.equal(shared.status, 200);

    const caregiverView = await request('GET', '/api/location', { cookie: state.caregiverCookie });
    assert.equal(caregiverView.status, 200);
    assert.equal(caregiverView.body.length, 1);
    assert.equal(caregiverView.body[0].latitude, 10.3354);

    const patientCannotRead = await request('GET', '/api/location', { cookie: state.patientCookie });
    assert.equal(patientCannotRead.status, 403);

    const stopped = await request('POST', '/api/location', {
        cookie: state.patientCookie,
        body: { sharing: false },
    });
    assert.equal(stopped.status, 200);

    const afterStop = await request('GET', '/api/location', { cookie: state.caregiverCookie });
    assert.equal(afterStop.body.length, 0);
});

test('a patient can unlink from the caregiver', async () => {
    const removed = await request('DELETE', '/api/auth/link-caregiver', { cookie: state.patientCookie });
    assert.equal(removed.status, 200);

    const me = await request('GET', '/api/auth/me', { cookie: state.patientCookie });
    assert.equal(me.body.user.linkedCaregiver, null);
});

test('unknown routes return a JSON 404', async () => {
    const { status, body } = await request('GET', '/api/does-not-exist');
    assert.equal(status, 404);
    assert.equal(body.message, 'That page could not be found.');
});
