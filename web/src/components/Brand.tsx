export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 48 48" aria-hidden>
      <rect x="1" y="1" width="46" height="46" rx="13" fill="#10383e" stroke="#4e938c" strokeWidth=".8" />
      <path fill="#d9fffa" d="M8 12Q18 14 22 23L31 11 23 38Q21 39 20 36Z" />
      <path fill="#62d9bd" d="M27 25Q32 26 38 22L26 36Z" />
      <path fill="#ffd173" d="M36 6L37.6 11.4 43 13 37.6 14.6 36 20 34.4 14.6 29 13 34.4 11.4Z" />
    </svg>
  );
}
export function Brand() {
  return (
    <strong className="brand">
      <Mark />
      Vela
    </strong>
  );
}
