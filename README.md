# Pulsebudget

A browser-based timing workbench for developers planning periodic `SCHED_FIFO` threads on QNX SDP 8.0. It models fixed-priority, preemptive dispatch on a single CPU. Explore which job ran before a deadline rather than relying on aggregate CPU demand.

**[Open the live demo](https://daniil-kolobov-dev.github.io/pulsebudget/)** · No sign-in, installs, network calls, or external assets.

## Try it

1. Select **Tight deadline**. The synthetic workload shows three deadline misses at 40% modeled CPU demand.
2. Select a late job in the inspector. Compare its time spent running, waiting behind other jobs, and its time remaining when its deadline passed.
3. Edit the task CSV or change the execution budget scale. Compare the new trace against the original. A higher numeric `SCHED_FIFO` priority can preempt a running lower-priority thread; a newly ready equal-priority thread does not time-slice.

## Run and test

On a Linux desktop, open `index.html` in Chrome or Firefox. No QNX SDK or target is necessary for this **host simulator**. Run the source tests with Node.js 22 (no packages to install):

```sh
node --test tests/scheduler.test.cjs
```

`scheduler.js` models dispatch, deadline accounting, and job-level attribution. `app.js` renders the scenarios and traces. See the in-app review guide and [QNX SDP 8.0 scheduling documentation](https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.sys_arch/topic/kernel_Scheduling.html) for the semantics being modeled.

**Scope:** Results use supplied budgets, a finite observation window, and one CPU. They do not include interrupt or IPC overhead, lock contention, scheduling partitions, or multicore effects. No QNX 8.0 target execution or hardware measurements are claimed. Validate actual timings on a QNX SDP 8.0 target (hardware or QEMU) before using these numbers for engineering decisions. This is not a schedulability or safety certification tool.

**AI disclosure:** Hermes and an AI coding agent helped design and implement this prototype, including the scheduler, interface, tests, and documentation. The application itself does not call any AI model. Examples use synthetic data. MIT licensed.
