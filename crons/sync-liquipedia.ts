import { defineScheduled } from "void";

import { LiquipediaPausedError } from "../src/store/liquipediaBackoff";
import { sync } from "../src/sync";

export const cron = "* * * * *";

export default defineScheduled(async () => {
  try {
    await sync();
  } catch (error) {
    if (!(error instanceof LiquipediaPausedError)) throw error;
    console.warn(error.message);
  }
});
