import axios from 'axios'

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  withCredentials: true,
  // Show an error instead of waiting forever when the API is unreachable.
  timeout: 20000,
})

export function apiAssetUrl(path) {
  const baseUrl = api.defaults.baseURL.replace(/\/+$/, '')
  if (/^https?:\/\//i.test(baseUrl)) {
    return `${baseUrl}${path.replace(/^\/api/, '')}`
  }
  return path
}

export default api
