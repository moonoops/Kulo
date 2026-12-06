const pad = (v: number) => String(v).padStart(2, "0");

export function formatMessageTime(createdAt: number | undefined, now = new Date()): { label: string; title: string; dateTime: string } | undefined {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
  const d = new Date(createdAt);
  if (!Number.isFinite(d.getTime())) return undefined;
  const y = d.getFullYear();
  const day = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = y === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  return {
    label: sameDay ? time : `${y === now.getFullYear() ? "" : `${y}-`}${day} ${time}`,
    title: `${y}-${day} ${time}:${pad(d.getSeconds())} ${zone}`,
    dateTime: d.toISOString(),
  };
}
