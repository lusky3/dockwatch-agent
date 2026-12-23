import { describe, it, expect } from 'vitest';
import { loadApp } from '../helpers/app.mjs';

const t = loadApp();

describe('POST /api/notification/test', () => {
    it('says the agent cannot send notifications instead of reporting success', async () => {
        const res = await t.post('/api/notification/test', { linkId: 1, name: 'x' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Notifications are not sent by dockwatch-agent');
    });
});
