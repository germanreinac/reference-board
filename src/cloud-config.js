// Where Melti's cloud is (a Supabase project). While these are empty, Melti works without
// it: boards stay in the browser, with Google Drive as an option.
//
// Both are meant to be public: they only say where the cloud is. What protects the boards
// is the sign-in, and the rules in cloud/setup.sql (everyone sees only their own).
// NEVER put the database password or a "secret"/"service_role" key here.
const LIVE = { url: '', key: '' };
export const CONFIG = globalThis.__meltiCloud || LIVE;
