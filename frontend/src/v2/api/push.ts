/**
 * Alerts on a phone (Web Push): the server's state and its list of devices.
 * The server never returns its private key or a device's endpoint; a device
 * carries `endpoint_tag` so this browser can find its own row
 * (`ui/push.ts` `currentEndpointTag`).
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import {
    getPushStateApiPushGetOptions,
    getQuickApproveApiJobsJobIdQuickApproveGetOptions,
    getQuickApproveApiJobsJobIdQuickApproveGetQueryKey,
    getPushStateApiPushGetQueryKey,
    listPushDevicesApiPushDevicesGetOptions,
    listPushDevicesApiPushDevicesGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import {
    postQuickApproveApiJobsJobIdQuickApprovePost,
    removePushDeviceApiPushDevicesDeviceIdDelete,
    renamePushDeviceApiPushDevicesDeviceIdPatch,
    startPushApiPushStartPost,
    subscribePushDeviceApiPushDevicesPost,
    testPushDeviceApiPushDevicesDeviceIdTestPost,
} from './generated/sdk.gen';
import type { PushSubscribeBody } from './generated/types.gen';

export type {
    PushDeviceResponse as PushDevice,
    PushStateResponse as PushState,
    PushTestResponse as PushTest,
    QuickApproveResponse as QuickApprove,
    QuickApproveResult,
    QuickItemResponse as QuickItem,
} from './generated/types.gen';

export const pushStateQuery = () => getPushStateApiPushGetOptions();
export const pushStateKey = () => getPushStateApiPushGetQueryKey();
export const pushDevicesQuery = () => listPushDevicesApiPushDevicesGetOptions();
export const pushDevicesKey = () => listPushDevicesApiPushDevicesGetQueryKey();

/** Turn alerts on: the server makes its key pair the first time. Answers the public key. */
export const startPush = async () => (await startPushApiPushStartPost({ throwOnError: true })).data;
export const saveDevice = async (body: PushSubscribeBody) =>
    (await subscribePushDeviceApiPushDevicesPost({ body, throwOnError: true })).data;
export const renameDevice = async (id: number, label: string) =>
    (await renamePushDeviceApiPushDevicesDeviceIdPatch({ path: { device_id: id }, body: { label }, throwOnError: true }))
        .data;
export const removeDevice = async (id: number) => {
    await removePushDeviceApiPushDevicesDeviceIdDelete({ path: { device_id: id }, throwOnError: true });
};
export const testDevice = async (id: number) =>
    (await testPushDeviceApiPushDevicesDeviceIdTestPost({ path: { device_id: id }, throwOnError: true })).data;

/**
 * Quick approve from the review alert: what one tap would add and skip, or why
 * it can't. Always asked fresh: the disc may have moved on since the alert.
 */
export const quickApproveQuery = (jobId: number) => ({
    ...getQuickApproveApiJobsJobIdQuickApproveGetOptions({ path: { job_id: jobId } }),
    staleTime: 0,
    meta: { localCopy: false },
});
export const quickApproveKey = (jobId: number) =>
    getQuickApproveApiJobsJobIdQuickApproveGetQueryKey({ path: { job_id: jobId } });
/** Add the disc as shown (`expect`: the digest shown). The server decides again; 409 says why not. */
export const quickApprove = async (jobId: number, expect: string) =>
    (await postQuickApproveApiJobsJobIdQuickApprovePost({ path: { job_id: jobId }, body: { expect }, throwOnError: true }))
        .data;
