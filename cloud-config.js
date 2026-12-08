/* Public connection settings for the DoNext cloud (Supabase).
   The "publishable" key is designed to be public: it only lets the browser
   talk to the database, and Row Level Security rules decide what each
   signed-in user can see (only their own rows). Never put a secret /
   service_role key in this file. */
window.CLOUD_CONFIG = {
  url: 'https://qjharlegfvlnzehbvgok.supabase.co',
  key: 'sb_publishable_XmEr_CM288y2CLd3GFSZ2A_moIi8dJK',
  // Public key for push notifications (safe to publish; the matching private key stays in Supabase secrets)
  vapidPublicKey: 'BE1qM9OKKH5W1ARrm9TETiIysQi8zvl1IDX-zym31VT1IJ24m4Udq32uLsFo9ptuRk90UiyvRq4PfOfZgwglmWo',
};
