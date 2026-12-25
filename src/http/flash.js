// A short message that the next page shows once.
const FLASH_COOKIE = 'health_flash';
const FLASH_MAX_LENGTH = 500;

function setFlashCookie(res, kind, text, { cookieSecure }) {
  const value = Buffer.from(JSON.stringify({ kind, text: String(text).slice(0, FLASH_MAX_LENGTH) })).toString('base64url');
  res.cookie(FLASH_COOKIE, value, { httpOnly: true, sameSite: 'lax', secure: cookieSecure, maxAge: 60_000, path: '/' });
}

module.exports = { FLASH_COOKIE, FLASH_MAX_LENGTH, setFlashCookie };
