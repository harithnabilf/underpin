/** Synthetic product data. Everything is derived from the row id, so every seed of size n is identical. */

/** Script that creates and fills public.products with n rows. */
export function seedSql(n = 20000) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 5_000_000) throw new RangeError('Row count must be between 1 and 5,000,000');
  // The surveyor samples the first 2,000 ids. Rare shapes start after that, so only the full dry run can find them.
  const quiet = n > 4000 ? 2000 : Math.floor(n / 2);
  const step = Math.max(25, Math.floor((n - quiet) / 16));
  return `
create table public.products (
  id bigint primary key,
  name text not null,
  price text,
  updated_at timestamptz default now()
);
insert into public.products (id, name, price)
select id,
  (array['Batik','Rattan','Copper','Ceramic','Teak','Linen','Enamel','Pandan','Woven','Glass','Bamboo'])[1 + id % 11] || ' ' ||
  (array['mug','tray','lamp','basket','stool','teapot','scarf','bowl','clock','jar','mat','shelf','fan'])[1 + id % 13] || ' ' || id,
  case
    when r >= 7 and (r - 7) % ${step} = 0 and (r - 7) / ${step} < 16
      then to_char(1250 + ((r - 7) / ${step}) * 150, 'FM9,999')
    when r > 0 and r % 300 = 11 then (array['N/A','TBC','call us',''])[1 + (r / 300) % 4]
    when r > 0 and r % 180 = 13 then (array['free','FOC'])[1 + (r / 180) % 2]
    when r > 0 and r % 45 = 5 then
      case when r % 4 = 0 then '1.' || lpad((id % 1000)::text, 3, '0') || ',00' else (whole)::text || ',' || cents end
    when mix < 30 then 'RM ' || whole || '.' || cents
    when mix < 40 then (1 + id % 9)::text || ',' || lpad((id * 37 % 1000)::text, 3, '0') || '.' || cents
    when mix < 44 then 'USD ' || whole || '.' || cents
    when mix < 50 then whole || '.' || cents || ' MYR'
    when mix < 53 then 'SGD ' || whole || '.' || cents
    when mix < 55 then 'JPY ' || (whole * 10)
    else whole || '.' || cents
  end
from (
  select id, id - ${quiet} as r, id * 7919 % 100 as mix, 1 + id * 7907 % 480 as whole,
    (array['00','50','90','99','25'])[1 + id * 31 % 5] as cents
  from generate_series(1::bigint, ${n}::bigint) as id
) s;
analyze public.products;
`;
}

/** Script that removes the demo table and everything Underpin created. */
export function resetSql() {
  return `
drop table if exists public.products cascade;
drop schema if exists underpin_rehearsal cascade;
drop schema if exists underpin cascade;
`;
}
