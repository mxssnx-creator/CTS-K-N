# Window C, judged per symbol and side against judged config-wide (child cap 2)

Same recorded window, same eight starter plans, same costs; only whose closes judge a lane differs (docs/config-wide-windows.md).

## Per symbol and side (the engine today: `--window-scope=symbol`, the default)



Windows (validation days only, all figures out-of-sample): C = C-prehist-1125__dev-1126-1128__val-1129-1201
Cost: 0.15% round trip (stress 0.26%). 100 USD notional per position, 8 starter plans pooled. Child limit: 2.

## Window C
Unfiltered tape: 12537 positions, PF 0.647, net -1995.4 USD, -0.159 USD per order (24105 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
ongoing               400/150/150/150          347  0.550   -85.9  -0.247    0/8  0.33    0.263  |               389@0.562 347@0.550 347@0.550 347@0.550
base-no-last          40/150/150/150           332  0.517   -87.7  -0.264    0/8  0.31    0.307  |               351@0.533 332@0.517 332@0.517 332@0.517
```

## Pooled over windows C

```
config                   exec      PF      net  net/ord   vs raw  plans+  DDmax% PFstress                   PF/window
(unfiltered tape)       12537   0.647  -1995.4   -0.159
ongoing                   347   0.550    -85.9   -0.247   -0.088     0/8    0.33    0.263   C:0.550(347)
base-no-last              332   0.517    -87.7   -0.264   -0.105     0/8    0.31    0.307   C:0.517(332)
```

Per-stage PF of the trades each stage admits (pooled), with how many lanes were evaluated and carried:

```
config                     Base n@PF     Main n@PF     Real n@PF     Exec n@PF   evaluated per opportunity (Base/Main/Real/Exec)   passed/carried per opportunity
ongoing                    389@0.562     347@0.550     347@0.550     347@0.550   400.0/2.1/3.4/6.6                       0.1/0.2/0.4/0.9 / 0.0/0.1/0.1/0.3
base-no-last               351@0.533     332@0.517     332@0.517     332@0.517   40.0/1.5/2.7/5.2                        0.0/0.2/0.4/0.7 / 0.0/0.1/0.1/0.2
```

## Decision against the incumbent `ongoing`

Rules, fixed in advance (a challenger must satisfy every one):
1. pooled PF at least 0.03 above the incumbent; 2. pooled net not below the incumbent; 3. at least 80% of the incumbent's orders;
4. stress-cost PF not below the incumbent; 5. higher PF than the incumbent in at least two thirds of the windows;
6. holdout windows (none given) PF not below the incumbent; 7. Base lanes at most 1.25x the incumbent's; 8. drawdown not above 1.5x the incumbent's (or 0.5 points).
Sample rule: a profit factor from fewer than 30 pooled orders is not evidence. When the incumbent has fewer, the comparison is INCONCLUSIVE and the challenger is judged on its own absolute standing below; a challenger with fewer is never adopted.

Efficiency rule (added after window C had been seen and before the other windows were run; it never replaces the rules above, it only names a cheaper default that is not worse):
E1. pooled PF not more than 0.03 below the incumbent; E2. net per order not more than 0.03 USD below; E3. at least 80% of the incumbent's orders; E4. stress-cost PF not more than 0.03 below;
E5. PF not more than 0.05 below the incumbent in at least three quarters of the windows; E6. lanes evaluated per opportunity (all stages) at most 60% of the incumbent's; E7. pooled net not below the incumbent's by more than 25% of its size.

- **base-no-last**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, FAIL PF wins >= 1/1, pass holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.517 vs 0.550, 332 vs 347 orders, net -87.7 vs -85.9; wins 0/1)
  - efficiency: no - FAIL E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 1/1, pass E6 work 12%, pass E7 net

## Lane types that qualified at least once (of those evaluated), pooled

```
config                          Base          Main          Real          Exec
ongoing                      225/400        76/150        76/150        76/150
base-no-last                   32/40        84/150        84/150        84/150
```

## Absolute standing

Best pooled PF among configurations with at least 30 orders: ongoing 0.550 on 347 orders, net -85.9 USD; the unfiltered tape is 0.647.
No configuration has at least 30 orders, PF >= 1.10 and positive net in every window.

## Config-wide (`--window-scope=config`): the configuration's own closes across all symbols and both sides



Windows (validation days only, all figures out-of-sample): C = C-prehist-1125__dev-1126-1128__val-1129-1201
Cost: 0.15% round trip (stress 0.26%). 100 USD notional per position, 8 starter plans pooled. Child limit: 2.

## Window C
Unfiltered tape: 12537 positions, PF 0.647, net -1995.4 USD, -0.159 USD per order (24105 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
ongoing               400/150/150/150         4397  0.576  -909.5  -0.207    0/8  2.46    0.395  |              4841@0.5714397@0.5764397@0.5764397@0.576
base-last-main        200/150/150/150         4013  0.587  -806.2  -0.201    0/8  1.96    0.404  |              4428@0.5854013@0.5874013@0.5874013@0.587
base-last-main-short0 225/179/179/179         4377  0.577  -914.6  -0.209    0/8  2.10    0.403  |              4735@0.5644377@0.5774377@0.5774377@0.577
```

## Pooled over windows C

```
config                   exec      PF      net  net/ord   vs raw  plans+  DDmax% PFstress                   PF/window
(unfiltered tape)       12537   0.647  -1995.4   -0.159
ongoing                  4397   0.576   -909.5   -0.207   -0.048     0/8    2.46    0.395   C:0.576(4397)
base-last-main           4013   0.587   -806.2   -0.201   -0.042     0/8    1.96    0.404   C:0.587(4013)
base-last-main-short0    4377   0.577   -914.6   -0.209   -0.050     0/8    2.10    0.403   C:0.577(4377)
```

Per-stage PF of the trades each stage admits (pooled), with how many lanes were evaluated and carried:

```
config                     Base n@PF     Main n@PF     Real n@PF     Exec n@PF   evaluated per opportunity (Base/Main/Real/Exec)   passed/carried per opportunity
ongoing                   4841@0.571    4397@0.576    4397@0.576    4397@0.576   400.0/34.2/57.3/112.4                   16.7/4.9/9.9/19.8 / 0.7/1.1/2.2/4.4
base-last-main            4428@0.585    4013@0.587    4013@0.587    4013@0.587   200.0/32.3/53.4/104.6                   8.8/4.8/9.8/19.5 / 0.6/1.1/2.1/4.1
base-last-main-short0     4735@0.564    4377@0.577    4377@0.577    4377@0.577   225.0/40.7/68.3/133.9                   10.8/6.2/12.5/24.9 / 0.7/1.2/2.3/4.5
```

## Decision against the incumbent `ongoing`

Rules, fixed in advance (a challenger must satisfy every one):
1. pooled PF at least 0.03 above the incumbent; 2. pooled net not below the incumbent; 3. at least 80% of the incumbent's orders;
4. stress-cost PF not below the incumbent; 5. higher PF than the incumbent in at least two thirds of the windows;
6. holdout windows (none given) PF not below the incumbent; 7. Base lanes at most 1.25x the incumbent's; 8. drawdown not above 1.5x the incumbent's (or 0.5 points).
Sample rule: a profit factor from fewer than 30 pooled orders is not evidence. When the incumbent has fewer, the comparison is INCONCLUSIVE and the challenger is judged on its own absolute standing below; a challenger with fewer is never adopted.

Efficiency rule (added after window C had been seen and before the other windows were run; it never replaces the rules above, it only names a cheaper default that is not worse):
E1. pooled PF not more than 0.03 below the incumbent; E2. net per order not more than 0.03 USD below; E3. at least 80% of the incumbent's orders; E4. stress-cost PF not more than 0.03 below;
E5. PF not more than 0.05 below the incumbent in at least three quarters of the windows; E6. lanes evaluated per opportunity (all stages) at most 60% of the incumbent's; E7. pooled net not below the incumbent's by more than 25% of its size.

- **base-last-main**: keep incumbent - FAIL PF +0.03, pass net >=, pass orders >= 80%, pass stress PF >=, pass PF wins >= 1/1, pass holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.587 vs 0.576, 4013 vs 4397 orders, net -806.2 vs -909.5; wins 1/1)
  - efficiency: no - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 1/1, FAIL E6 work 65%, pass E7 net
- **base-last-main-short0**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, pass PF wins >= 1/1, pass holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.577 vs 0.576, 4377 vs 4397 orders, net -914.6 vs -909.5; wins 1/1)
  - efficiency: no - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 1/1, FAIL E6 work 77%, pass E7 net

## Lane types that qualified at least once (of those evaluated), pooled

```
config                          Base          Main          Real          Exec
ongoing                      400/400       140/150       140/150       140/150
base-last-main               200/200       140/150       140/150       140/150
base-last-main-short0        225/225       165/179       165/179       165/179
```

## Absolute standing

Best pooled PF among configurations with at least 30 orders: base-last-main 0.587 on 4013 orders, net -806.2 USD; the unfiltered tape is 0.647.
No configuration has at least 30 orders, PF >= 1.10 and positive net in every window.
