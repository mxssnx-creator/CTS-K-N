# Last-N lane configuration comparison

Windows (validation days only, all figures out-of-sample): A = A-prehist-1105__dev-1106-1108__val-1109-1111; C = C-prehist-1125__dev-1126-1128__val-1129-1201; D = D-prehist-1118__dev-1119-1121__val-1122-1124
Cost: 0.15% round trip (stress 0.26%). 100 USD notional per position, 8 starter plans pooled. Child limit: none.

## Window A
Unfiltered tape: 14856 positions, PF 0.636, net -2451.8 USD, -0.165 USD per order (27035 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  385  0.460  -118.0  -0.307    0/8  0.43    0.359  |               385@0.460 385@0.460 385@0.460 385@0.460
ongoing               400/150/150/150          792  0.614  -155.1  -0.196    1/8  0.66    0.532  |               853@0.627 792@0.614 792@0.614 792@0.614
base-last-main        200/150/150/150          797  0.575  -176.7  -0.222    1/8  0.70    0.547  |               846@0.588 797@0.575 797@0.575 797@0.575
base-no-last          40/150/150/150           720  0.590  -152.1  -0.211    1/8  0.61    0.493  |               747@0.607 720@0.590 720@0.590 720@0.590
compact               32/75/75/75              629  0.612  -125.0  -0.199    1/8  0.57    0.546  |               661@0.641 629@0.612 629@0.612 629@0.612
short0                450/179/179/179         2574  0.583  -540.1  -0.210    0/8  1.46    0.391  |              2631@0.5902574@0.5832574@0.5832574@0.583
base-last-main-short0 225/179/179/179         2610  0.570  -573.8  -0.220    0/8  1.54    0.401  |              2637@0.5722610@0.5702610@0.5702610@0.570
```

## Window C
Unfiltered tape: 12537 positions, PF 0.647, net -1995.4 USD, -0.159 USD per order (24105 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  193  0.413   -66.4  -0.344    0/8  0.20    0.218  |               193@0.413 193@0.413 193@0.413 193@0.413
ongoing               400/150/150/150          352  0.552   -86.6  -0.246    0/8  0.33    0.263  |               389@0.562 352@0.552 352@0.552 352@0.552
base-last-main        200/150/150/150          372  0.518   -98.5  -0.265    0/8  0.33    0.323  |               403@0.525 372@0.518 372@0.518 372@0.518
base-no-last          40/150/150/150           332  0.517   -87.7  -0.264    0/8  0.31    0.307  |               351@0.533 332@0.517 332@0.517 332@0.517
compact               32/75/75/75              271  0.521   -71.2  -0.263    0/8  0.29    0.195  |               294@0.530 271@0.521 271@0.521 271@0.521
short0                450/179/179/179         1733  0.531  -421.1  -0.243    0/8  1.13    0.387  |              1776@0.5361733@0.5311733@0.5311733@0.531
base-last-main-short0 225/179/179/179         1765  0.539  -420.7  -0.238    0/8  1.03    0.380  |              1779@0.5421765@0.5391765@0.5391765@0.539
```

## Window D
Unfiltered tape: 14008 positions, PF 0.645, net -2266.6 USD, -0.162 USD per order (29513 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  185  0.441   -56.6  -0.306    0/8  0.22    0.319  |               185@0.441 185@0.441 185@0.441 185@0.441
ongoing               400/150/150/150          544  0.657   -89.4  -0.164    2/8  0.54    0.487  |               587@0.625 544@0.657 544@0.657 544@0.657
base-last-main        200/150/150/150          561  0.650   -93.2  -0.166    2/8  0.56    0.482  |               598@0.627 561@0.650 561@0.650 561@0.650
base-no-last          40/150/150/150           498  0.685   -73.6  -0.148    2/8  0.46    0.478  |               520@0.670 498@0.685 498@0.685 498@0.685
compact               32/75/75/75              431  0.631   -77.5  -0.180    2/8  0.47    0.527  |               468@0.623 431@0.631 431@0.631 431@0.631
short0                450/179/179/179         2176  0.609  -416.6  -0.191    0/8  1.08    0.440  |              2220@0.6032176@0.6092176@0.6092176@0.609
base-last-main-short0 225/179/179/179         2232  0.640  -386.2  -0.173    1/8  0.92    0.473  |              2244@0.6372232@0.6402232@0.6402232@0.640
```

## Pooled over windows A + C + D

```
config                   exec      PF      net  net/ord   vs raw  plans+  DDmax% PFstress                   PF/window
(unfiltered tape)       41401   0.642  -6713.8   -0.162
scalar                    763   0.443   -241.1   -0.316   -0.154    0/24    0.43    0.309   A:0.460(385) C:0.413(193) D:0.441(185)
ongoing                  1688   0.613   -331.1   -0.196   -0.034    3/24    0.66    0.470   A:0.614(792) C:0.552(352) D:0.657(544)
base-last-main           1730   0.584   -368.4   -0.213   -0.051    3/24    0.70    0.486   A:0.575(797) C:0.518(372) D:0.650(561)
base-no-last             1550   0.602   -313.4   -0.202   -0.040    3/24    0.61    0.455   A:0.590(720) C:0.517(332) D:0.685(498)
compact                  1331   0.598   -273.7   -0.206   -0.043    3/24    0.57    0.477   A:0.612(629) C:0.521(271) D:0.631(431)
short0                   6483   0.577  -1377.7   -0.213   -0.050    0/24    1.46    0.406   A:0.583(2574) C:0.531(1733) D:0.609(2176)
base-last-main-short0    6607   0.584  -1380.7   -0.209   -0.047    1/24    1.54    0.418   A:0.570(2610) C:0.539(1765) D:0.640(2232)
```

Per-stage PF of the trades each stage admits (pooled), with how many lanes were evaluated and carried:

```
config                     Base n@PF     Main n@PF     Real n@PF     Exec n@PF   evaluated per opportunity (Base/Main/Real/Exec)   passed/carried per opportunity
scalar                     763@0.443     763@0.443     763@0.443     763@0.443   1.0/0.0/0.0/0.0                         0.0/0.0/0.0/0.0 / 0.0/0.0/0.0/0.0
ongoing                   1829@0.611    1688@0.613    1688@0.613    1688@0.613   400.0/10.0/68.9/797.0                   0.2/1.4/15.9/243.0 / 0.2/1.4/15.9/243.0
base-last-main            1847@0.586    1730@0.584    1730@0.584    1730@0.584   200.0/6.6/55.1/729.9                    0.1/1.1/14.6/240.3 / 0.1/1.1/14.6/240.3
base-no-last              1618@0.609    1550@0.602    1550@0.602    1550@0.602   40.0/3.1/22.1/254.5                     0.1/0.4/5.1/76.9 / 0.1/0.4/5.1/76.9
compact                   1423@0.611    1331@0.598    1331@0.598    1331@0.598   32.0/2.3/17.1/201.7                     0.0/0.3/4.0/61.8 / 0.0/0.3/4.0/61.8
short0                    6627@0.579    6483@0.577    6483@0.577    6483@0.577   450.0/40.4/322.3/3897.9                 0.7/5.5/66.1/1061.9 / 0.7/5.5/66.1/1061.9
base-last-main-short0     6660@0.585    6607@0.584    6607@0.584    6607@0.584   225.0/25.1/227.0/3078.0                 0.4/3.8/52.2/904.3 / 0.4/3.8/52.2/904.3
```

## Decision against the incumbent `ongoing`

Rules, fixed in advance (a challenger must satisfy every one):
1. pooled PF at least 0.03 above the incumbent; 2. pooled net not below the incumbent; 3. at least 80% of the incumbent's orders;
4. stress-cost PF not below the incumbent; 5. higher PF than the incumbent in at least two thirds of the windows;
6. holdout windows (C, D) PF not below the incumbent; 7. Base lanes at most 1.25x the incumbent's; 8. drawdown not above 1.5x the incumbent's (or 0.5 points).
Sample rule: a profit factor from fewer than 30 pooled orders is not evidence. When the incumbent has fewer, the comparison is INCONCLUSIVE and the challenger is judged on its own absolute standing below; a challenger with fewer is never adopted.

Efficiency rule (added after window C had been seen and before the other windows were run; it never replaces the rules above, it only names a cheaper default that is not worse):
E1. pooled PF not more than 0.03 below the incumbent; E2. net per order not more than 0.03 USD below; E3. at least 80% of the incumbent's orders; E4. stress-cost PF not more than 0.03 below;
E5. PF not more than 0.05 below the incumbent in at least three quarters of the windows; E6. lanes evaluated per opportunity (all stages) at most 60% of the incumbent's; E7. pooled net not below the incumbent's by more than 25% of its size.

- **base-last-main**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, FAIL PF wins >= 2/3, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.584 vs 0.613, 1730 vs 1688 orders, net -368.4 vs -331.1; wins 0/3)
  - efficiency: no - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 3/3, FAIL E6 work 78%, pass E7 net
- **base-no-last**: keep incumbent - FAIL PF +0.03, pass net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 2/3, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.602 vs 0.613, 1550 vs 1688 orders, net -313.4 vs -331.1; wins 1/3)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 3/3, pass E6 work 25%, pass E7 net
- **compact**: keep incumbent - FAIL PF +0.03, pass net >=, FAIL orders >= 80%, pass stress PF >=, FAIL PF wins >= 2/3, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.598 vs 0.613, 1331 vs 1688 orders, net -273.7 vs -331.1; wins 0/3)
  - efficiency: no - pass E1 PF, pass E2 net/order, FAIL E3 orders, pass E4 stress PF, pass E5 windows 3/3, pass E6 work 20%, pass E7 net
- **short0**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 2/3, FAIL holdout PF >=, pass Base lanes <= 1.25x, FAIL drawdown (PF 0.577 vs 0.613, 6483 vs 1688 orders, net -1377.7 vs -331.1; wins 0/3)
  - efficiency: no - FAIL E1 PF, pass E2 net/order, pass E3 orders, FAIL E4 stress PF, pass E5 windows 3/3, FAIL E6 work 369%, FAIL E7 net
- **base-last-main-short0**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 2/3, FAIL holdout PF >=, pass Base lanes <= 1.25x, FAIL drawdown (PF 0.584 vs 0.613, 6607 vs 1688 orders, net -1380.7 vs -331.1; wins 0/3)
  - efficiency: no - pass E1 PF, pass E2 net/order, pass E3 orders, FAIL E4 stress PF, pass E5 windows 3/3, FAIL E6 work 279%, FAIL E7 net

## Lane types that qualified at least once (of those evaluated), pooled

```
config                          Base          Main          Real          Exec
scalar                           1/1           1/1           1/1           1/1
ongoing                      279/400       110/150       110/150       110/150
base-last-main               143/200       115/150       115/150       115/150
base-no-last                   34/40       114/150       114/150       114/150
compact                        32/32         65/75         65/75         65/75
short0                       329/450       150/179       150/179       150/179
base-last-main-short0        168/225       150/179       150/179       150/179
```

## Absolute standing

Best pooled PF among configurations with at least 30 orders: ongoing 0.613 on 1688 orders, net -331.1 USD; the unfiltered tape is 0.642.
No configuration has at least 30 orders, PF >= 1.10 and positive net in every window.
