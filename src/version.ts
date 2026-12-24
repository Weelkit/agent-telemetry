import { name, version } from "../package.json";

/** Read from package.json, so events can never report a version that was not released. */
export const SDK_NAME: string = name;
export const SDK_VERSION: string = version;
