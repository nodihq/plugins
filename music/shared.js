export const audio = /[^/\\]\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|weba)$/i;
export const separator = path => path.startsWith('/') ? '/' : '\\';
export const basename = path => path.slice(path.lastIndexOf(separator(path)) + 1);
export function dirname(path) {
  const i = path.lastIndexOf(separator(path));
  return path.slice(0, Math.max(path.startsWith('/') ? 1 : 3, i));
}
export function join(path, name) {
  const sep = separator(path);
  return path + (path.endsWith(sep) ? '' : sep) + name;
}
export function validLocation(item) {
  const path = item?.path;
  return typeof item?.device === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(item.device) &&
    typeof path === 'string' && path.length <= 32768 && !path.includes('\0') &&
    /^(?:\/(?![/\\])|[a-z]:\\(?![/\\]))/i.test(path) &&
    !path.split(/[/\\]/).some(part => part === '.' || part === '..' || part === '??');
}
export const isSong = item => validLocation(item) && audio.test(item.path);
export const isFolder = item => validLocation(item) && typeof item.id === 'string' && /^[a-f0-9]{32}$/.test(item.id);
export const fileKey = item => item.device + '\0' + item.path;
export const ref = ({ device, path }) => ({ device, path });
export const fallback = item => ({
  ...ref(item), title: basename(item.path).replace(/\.[^.]+$/, ''),
  artist: 'Unknown artist', album: 'Unknown album',
});
