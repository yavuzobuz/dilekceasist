import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { handleApiProxyError } from './lib/devProxyFallback.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(() => {
    return {
        server: {
            port: 3000,
            host: '0.0.0.0',
            proxy: {
                '/api': {
                    target: 'http://localhost:3001',
                    changeOrigin: true,
                    timeout: 600000,
                    proxyTimeout: 600000,
                    configure: (proxy) => {
                        proxy.on('error', handleApiProxyError);
                    },
                },
            },
            open: false,
            middlewareMode: false,
        },
        preview: {
            port: 3000,
            host: '0.0.0.0',
        },
        plugins: [react()],
        resolve: {
            alias: {
                '@': path.resolve(__dirname, '.'),
            },
        },
    };
});
