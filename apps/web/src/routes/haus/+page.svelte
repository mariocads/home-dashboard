<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { resolve } from '$app/paths';
  import LineChart from '#lib/charts/LineChart.svelte';
  import { formatTime, intFormat } from '#lib/format.ts';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  const view = $derived(data.view);

  const one = new Intl.NumberFormat('de-AT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const KIND_LABEL: Record<string, string> = {
    light: 'Licht',
    shading: 'Beschattung',
    window: 'Fenster',
    contact: 'Kontakt',
  };
  const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];

  // Werte kommen bei jeder Änderung; alle 30 s nachladen reicht
  $effect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void invalidateAll();
    }, 30_000);
    return () => clearInterval(id);
  });
</script>

<svelte:head><title>Haus · Home</title></svelte:head>

<div class="stack">
  <header>
    <h1>Haus</h1>
    {#if view}
      <p class="muted" data-testid="house-state">
        <span class="dot" class:on={view.status.state === 'online'} aria-hidden="true"></span>
        {#if view.status.state === 'online'}
          Loxone verbunden · {view.lightsOn} von {view.lights} Lichtern an
        {:else}
          Keine aktuellen Werte von der Loxone{view.status.lastSuccessAt
            ? ` · Stand ${formatTime(view.status.lastSuccessAt)}`
            : ''}
        {/if}
      </p>
    {/if}
  </header>

  {#if !view}
    <section class="card">
      <p>Noch keine Daten von der Loxone.</p>
      <p class="muted small">
        Der Collector liest den Miniserver mit einem eigenen Benutzer. Einrichtung siehe docs/BETRIEB.md, den
        Zustand zeigt <a href={resolve('/einstellungen')}>Einstellungen → Loxone</a>.
      </p>
    </section>
  {:else}
    {#if view.alerts.length > 0}
      <section class="stack alerts" aria-label="Hinweise" data-testid="house-alerts">
        {#each view.alerts as alert (alert.slug)}
          <p class="card alert">{alert.text}</p>
        {/each}
      </section>
    {/if}

    {#if view.sensors.length > 0}
      <section class="grid" aria-label="Wetter">
        {#each view.sensors as s (s.slug)}
          <article class="card tile" class:warn={s.active} data-testid="house-sensor">
            <span class="label">{s.name}</span>
            <span class="value">{s.text}</span>
          </article>
        {/each}
      </section>
    {/if}

    {#if view.temperatures.length > 0}
      <section class="card stack" aria-labelledby="temp-heading">
        <h2 id="temp-heading">Temperatur heute</h2>
        <LineChart
          label="Temperatur der Wetterstation im Tagesverlauf"
          unit="°C"
          format={(x) => one.format(x)}
          tickFormat={(x) => intFormat.format(x)}
          height={160}
          testid="house-temp-chart"
          series={view.temperatures.map((t, i) => ({
            label: t.label,
            color: SERIES[i % SERIES.length]!,
            points: t.points,
          }))}
        />
      </section>
    {/if}

    {#each view.rooms as room (room.name)}
      <section class="card stack room" aria-label={room.name ?? 'Ohne Raum'} data-testid="house-room">
        <h2>{room.name ?? 'Ohne Raum'}</h2>
        <ul>
          {#each room.items as item (item.slug)}
            <li class:active={item.active} data-kind={item.kind}>
              <span class="name">
                {item.name}
                <span class="muted kind">{KIND_LABEL[item.kind] ?? ''}</span>
              </span>
              <span class="state">{item.text}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/each}

    <p class="muted small">
      Nur lesend über den Benutzer des Dashboards. Werte werden bei jeder Änderung gespeichert, Wetterwerte
      höchstens alle 15 Minuten.
    </p>
  {/if}
</div>

<style>
  header p {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--text-muted);
  }

  .dot.on {
    background: var(--ok);
  }

  .alerts {
    gap: 8px;
  }

  .alert {
    margin: 0;
    font-weight: 600;
    border-left: 4px solid var(--energy);
  }

  .tile {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .tile.warn {
    border-left: 4px solid var(--energy);
  }

  .label {
    font-size: 0.85rem;
    color: var(--text-muted);
  }

  .value {
    font-size: 1.5rem;
    font-weight: 700;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .room h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  li {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    padding: 8px 0;
    border-top: 1px solid var(--border);
  }

  li:first-child {
    border-top: 0;
  }

  .kind {
    font-size: 0.75rem;
    margin-left: 4px;
  }

  .state {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  li.active .state {
    font-weight: 600;
  }

  .small {
    font-size: 0.8rem;
  }
</style>
