/**
 * A meter provider that keeps every measurement in memory, for tests.
 *
 * `@opentelemetry/sdk-metrics` is not a dependency of this package, so tests
 * register this small implementation of the API interfaces instead. It is not
 * imported by any code that runs in the server.
 */

import {
  type Attributes,
  type Meter,
  type MeterProvider,
  metrics,
  type ObservableCallback,
  type ObservableResult,
} from "@opentelemetry/api";

/** One value a synchronous instrument received. */
export interface Measurement {
  /** Instrument name. */
  name: string;
  /** Instrument kind: `counter`, `histogram`. */
  kind: "counter" | "histogram";
  /** Unit the instrument was created with. */
  unit: string | undefined;
  /** Bucket bounds the instrument suggested, for a histogram. */
  buckets: number[] | undefined;
  /** The recorded value. */
  value: number;
  /** Attributes of the measurement. */
  attributes: Attributes;
}

/** An observable instrument and the callbacks registered on it. */
interface ObservableInstrument {
  name: string;
  unit: string | undefined;
  callbacks: Set<ObservableCallback>;
}

/** Keeps the measurements of every meter it hands out. */
export class TestMeterProvider implements MeterProvider {
  /** Every measurement, in the order it was made. */
  readonly measurements: Measurement[] = [];
  /** Observable instruments by name. */
  readonly observables = new Map<string, ObservableInstrument>();
  /** The `[name, version]` of each meter asked for. */
  readonly meters: Array<[string, string | undefined]> = [];

  /** @inheritdoc */
  getMeter(name: string, version?: string): Meter {
    this.meters.push([name, version]);
    const record = (
      kind: Measurement["kind"],
      instrument: string,
      options: { unit?: string; advice?: { explicitBucketBoundaries?: number[] } } = {},
    ) => ({
      [kind === "counter" ? "add" : "record"]: (
        value: number,
        attributes?: Attributes,
      ) => {
        this.measurements.push({
          name: instrument,
          kind,
          unit: options.unit,
          buckets: options.advice?.explicitBucketBoundaries,
          value,
          attributes: { ...attributes },
        });
      },
    });
    const observable = (instrument: string, options: { unit?: string } = {}) => {
      // One instrument per name, as in the SDK: a second one shares the callbacks
      const entry: ObservableInstrument = this.observables.get(instrument) ?? {
        name: instrument,
        unit: options.unit,
        callbacks: new Set(),
      };
      this.observables.set(instrument, entry);
      return {
        addCallback: (callback: ObservableCallback) => entry.callbacks.add(callback),
        removeCallback: (callback: ObservableCallback) =>
          entry.callbacks.delete(callback),
      };
    };
    const unsupported = () => {
      throw new Error("Instrument not supported by the test meter provider");
    };
    // The cast is the whole point of a hand-written fake: only what the server uses is implemented.
    return {
      createCounter: (instrument: string, options?: { unit?: string }) =>
        record("counter", instrument, options),
      createHistogram: (instrument: string, options?: { unit?: string }) =>
        record("histogram", instrument, options),
      createObservableGauge: observable,
      createGauge: unsupported,
      createUpDownCounter: unsupported,
      createObservableCounter: unsupported,
      createObservableUpDownCounter: unsupported,
      addBatchObservableCallback: unsupported,
      removeBatchObservableCallback: unsupported,
    } as unknown as Meter;
  }

  /**
   * Makes this provider the global one, replacing any other.
   * Call {@link unregister} when the test ends.
   */
  register(): void {
    metrics.disable();
    metrics.setGlobalMeterProvider(this);
  }

  /** Removes the global meter provider, so the API hands out no-op instruments again. */
  unregister(): void {
    metrics.disable();
  }

  /**
   * The measurements of one instrument.
   * @param name - Instrument name.
   * @param attributes - When given, only measurements that carry all of these.
   */
  of(name: string, attributes?: Attributes): Measurement[] {
    return this.measurements.filter(
      (m) =>
        m.name === name &&
        Object.entries(attributes ?? {}).every(
          ([key, value]) => m.attributes[key] === value,
        ),
    );
  }

  /**
   * The sum of the values of one instrument.
   * @param name - Instrument name.
   * @param attributes - When given, only measurements that carry all of these.
   */
  sum(name: string, attributes?: Attributes): number {
    return this.of(name, attributes).reduce((total, m) => total + m.value, 0);
  }

  /**
   * Runs the callbacks of an observable instrument, as a reader collecting would.
   * @param name - Instrument name.
   * @returns What the callbacks observed.
   */
  async collect(name: string): Promise<Array<{ value: number; attributes: Attributes }>> {
    const seen: Array<{ value: number; attributes: Attributes }> = [];
    const result: ObservableResult = {
      observe: (value: number, attributes?: Attributes) => {
        seen.push({ value, attributes: { ...attributes } });
      },
    };
    for (const callback of this.observables.get(name)?.callbacks ?? []) {
      await callback(result);
    }
    return seen;
  }
}

/**
 * A meter provider whose instruments fail, for tests that check a failing
 * recording leaves the server's behavior alone.
 */
export class ThrowingMeterProvider extends TestMeterProvider {
  /**
   * @param failAt - `record` creates the instruments and throws when one records;
   *   `create` throws already when the server asks for an instrument.
   */
  constructor(private readonly failAt: "record" | "create" = "record") {
    super();
  }

  /** @inheritdoc */
  override getMeter(name: string, version?: string): Meter {
    super.getMeter(name, version);
    const fail = (): never => {
      throw new Error("The meter failed");
    };
    const instrument = () => {
      if (this.failAt === "create") {
        fail();
      }
      return { add: fail, record: fail };
    };
    const observable = () => {
      if (this.failAt === "create") {
        fail();
      }
      return { addCallback: fail, removeCallback: fail };
    };
    // Only what the server uses is implemented, as in the provider this extends.
    return {
      createCounter: instrument,
      createHistogram: instrument,
      createObservableGauge: observable,
    } as unknown as Meter;
  }
}
