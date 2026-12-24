import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "shop",
    compatibilityDate: "2026-12-01",
    env: {
      WEELKIT_SITE_SECRET: bindings.secret(),
      WEELKIT_PUBLIC_HOSTS: bindings.secret(),
      WEELKIT_ENDPOINT: bindings.secret(),
      WEELKIT_INGEST_KEY: bindings.secret(),
      WEELKIT_ENV: bindings.secret(),
    },
  },
});
