import tempUploadsHandler from '../../backend/storage/temp-uploads.js';

export const config = {
    api: {
        bodyParser: {
            sizeLimit: '1mb',
        },
    },
    maxDuration: 60,
};

export default tempUploadsHandler;
