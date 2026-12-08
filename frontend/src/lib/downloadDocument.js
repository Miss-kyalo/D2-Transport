import api from '../api';

const isAllowedUploadPath = (path) =>
    typeof path === 'string' && /^\/uploads\/(?:(?:depot|garage)\/)?[^/\\?#]+$/.test(path);

export async function fetchPrivateDocument(path) {
    if (!isAllowedUploadPath(path)) {
        throw new Error('Unsupported document location.');
    }
    const origin = new URL(api.defaults.baseURL, window.location.origin).origin;
    return api.get(new URL(path, origin).href, { responseType: 'blob' });
}

export async function downloadDocument(path) {
    const response = await fetchPrivateDocument(path);
    const url = URL.createObjectURL(new Blob([response.data], { type: 'application/octet-stream' }));
    try {
        const link = document.createElement('a');
        link.href = url;
        link.download = decodeURIComponent(path.split('/').pop());
        document.body.appendChild(link);
        link.click();
        link.remove();
    } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
}
