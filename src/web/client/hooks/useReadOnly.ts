/**
 * Whether the server runs read-only, from the system health the Overview page
 * shows. Pages hide their add, refresh, remove, rename and job controls while
 * it is true, since the server refuses those writes.
 */
import { useSystemHealth } from "../api/hooks";

/**
 * @returns `true` while the health is loading and when the server reports
 *   read-only mode, so write controls never flash up on a read-only server.
 *   `false` once a writable server has answered, or when health fails to load.
 */
export function useReadOnly(): boolean {
  const { data, isPending } = useSystemHealth();
  return isPending || data?.readOnly === true;
}
