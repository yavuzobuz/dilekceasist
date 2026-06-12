const BACKEND_UNREACHABLE_MESSAGE = 'Backend API is unreachable. Start `npm run server` or `npm run dev:all`.';

const writeJson = (res, statusCode, payload) => {
    const body = JSON.stringify(payload);

    if (!res.headersSent) {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    }
    res.end(body);
};

const isOptionalPublicAnnouncementsRequest = (req) => {
    const rawUrl = String(req?.url || '');
    if (!rawUrl) return false;

    const url = new URL(rawUrl, 'http://localhost');
    return url.pathname === '/api/announcements' && url.searchParams.get('active') === 'true';
};

export const handleApiProxyError = (_err, req, res) => {
    if (isOptionalPublicAnnouncementsRequest(req)) {
        writeJson(res, 200, { announcements: [] });
        return;
    }

    writeJson(res, 502, { error: BACKEND_UNREACHABLE_MESSAGE });
};
