# Last-N lane configuration comparison

Windows (validation days only, all figures out-of-sample): A = A-prehist-1105__dev-1106-1108__val-1109-1111; B = B-prehist-1112__dev-1113-1115__val-1116-1118; C = C-prehist-1125__dev-1126-1128__val-1129-1201; D = D-prehist-1118__dev-1119-1121__val-1122-1124
Cost: 0.15% round trip (stress 0.26%). 100 USD notional per position, 8 starter plans pooled. Child limit: none.

## Window A
Unfiltered tape: 14856 positions, PF 0.636, net -2451.8 USD, -0.165 USD per order (27035 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  385  0.460  -118.0  -0.307    0/8  0.43    0.359  |               385@0.460 385@0.460 385@0.460 385@0.460
ongoing               400/150/150/150          792  0.614  -155.1  -0.196    1/8  0.66    0.532  |               853@0.627 792@0.614 792@0.614 792@0.614
base-last-main        200/150/150/150          797  0.575  -176.7  -0.222    1/8  0.70    0.547  |               846@0.588 797@0.575 797@0.575 797@0.575
lean                  40/150/150/150           720  0.590  -152.1  -0.211    1/8  0.61    0.493  |               747@0.607 720@0.590 720@0.590 720@0.590
compact               32/75/75/75              629  0.612  -125.0  -0.199    1/8  0.57    0.546  |               661@0.641 629@0.612 629@0.612 629@0.612
ongoing-cap2          400/150/150/150          790  0.610  -156.7  -0.198    1/8  0.67    0.532  |               853@0.627 790@0.610 790@0.610 790@0.610
lean-cap2             40/150/150/150           720  0.590  -152.1  -0.211    1/8  0.61    0.493  |               747@0.607 720@0.590 720@0.590 720@0.590
ongoing-cap4          400/150/150/150          791  0.613  -155.7  -0.197    1/8  0.67    0.532  |               853@0.627 791@0.613 791@0.613 791@0.613
lean-cap4             40/150/150/150           720  0.590  -152.1  -0.211    1/8  0.61    0.493  |               747@0.607 720@0.590 720@0.590 720@0.590
```

## Window B
Unfiltered tape: 14868 positions, PF 0.622, net -2550.6 USD, -0.172 USD per order (33367 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  376  0.418  -129.1  -0.343    2/8  0.60    0.197  |               376@0.418 376@0.418 376@0.418 376@0.418
ongoing               400/150/150/150          878  0.545  -210.4  -0.240    1/8  1.23    0.496  |               962@0.535 878@0.545 878@0.545 878@0.545
base-last-main        200/150/150/150          926  0.546  -222.9  -0.241    0/8  1.25    0.490  |               995@0.534 926@0.546 926@0.546 926@0.546
lean                  40/150/150/150           839  0.528  -216.0  -0.257    0/8  1.21    0.467  |               879@0.526 839@0.528 839@0.528 839@0.528
compact               32/75/75/75              700  0.586  -148.8  -0.213    1/8  0.93    0.502  |               775@0.575 700@0.586 700@0.586 700@0.586
ongoing-cap2          400/150/150/150          852  0.532  -212.2  -0.249    1/8  1.22    0.500  |               962@0.535 852@0.532 852@0.532 852@0.532
lean-cap2             40/150/150/150           837  0.529  -215.0  -0.257    0/8  1.21    0.467  |               879@0.526 837@0.529 837@0.529 837@0.529
ongoing-cap4          400/150/150/150          870  0.539  -211.5  -0.243    1/8  1.23    0.500  |               962@0.535 870@0.539 870@0.539 870@0.539
lean-cap4             40/150/150/150           839  0.528  -216.0  -0.257    0/8  1.21    0.467  |               879@0.526 839@0.528 839@0.528 839@0.528
```

## Window C
Unfiltered tape: 12537 positions, PF 0.647, net -1995.4 USD, -0.159 USD per order (24105 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  193  0.413   -66.4  -0.344    0/8  0.20    0.218  |               193@0.413 193@0.413 193@0.413 193@0.413
ongoing               400/150/150/150          352  0.552   -86.6  -0.246    0/8  0.33    0.263  |               389@0.562 352@0.552 352@0.552 352@0.552
base-last-main        200/150/150/150          372  0.518   -98.5  -0.265    0/8  0.33    0.323  |               403@0.525 372@0.518 372@0.518 372@0.518
lean                  40/150/150/150           332  0.517   -87.7  -0.264    0/8  0.31    0.307  |               351@0.533 332@0.517 332@0.517 332@0.517
compact               32/75/75/75              271  0.521   -71.2  -0.263    0/8  0.29    0.195  |               294@0.530 271@0.521 271@0.521 271@0.521
ongoing-cap2          400/150/150/150          347  0.550   -85.9  -0.247    0/8  0.33    0.263  |               389@0.562 347@0.550 347@0.550 347@0.550
lean-cap2             40/150/150/150           332  0.517   -87.7  -0.264    0/8  0.31    0.307  |               351@0.533 332@0.517 332@0.517 332@0.517
ongoing-cap4          400/150/150/150          347  0.550   -85.9  -0.247    0/8  0.33    0.263  |               389@0.562 347@0.550 347@0.550 347@0.550
lean-cap4             40/150/150/150           332  0.517   -87.7  -0.264    0/8  0.31    0.307  |               351@0.533 332@0.517 332@0.517 332@0.517
```

## Window D
Unfiltered tape: 14008 positions, PF 0.645, net -2266.6 USD, -0.162 USD per order (29513 opportunities over development+validation). A configuration only adds value when its net per order beats this.

```
config                lanes/stage             exec     PF     net net/ord plans+   DD% PFstress  | stage-admit  Base      Main      Real      Exec
scalar                1/1/1/1                  185  0.441   -56.6  -0.306    0/8  0.22    0.319  |               185@0.441 185@0.441 185@0.441 185@0.441
ongoing               400/150/150/150          544  0.657   -89.4  -0.164    2/8  0.54    0.487  |               587@0.625 544@0.657 544@0.657 544@0.657
base-last-main        200/150/150/150          561  0.650   -93.2  -0.166    2/8  0.56    0.482  |               598@0.627 561@0.650 561@0.650 561@0.650
lean                  40/150/150/150           498  0.685   -73.6  -0.148    2/8  0.46    0.478  |               520@0.670 498@0.685 498@0.685 498@0.685
compact               32/75/75/75              431  0.631   -77.5  -0.180    2/8  0.47    0.527  |               468@0.623 431@0.631 431@0.631 431@0.631
ongoing-cap2          400/150/150/150          535  0.646   -91.1  -0.170    2/8  0.54    0.502  |               587@0.625 535@0.646 535@0.646 535@0.646
lean-cap2             40/150/150/150           499  0.683   -74.4  -0.149    2/8  0.47    0.487  |               520@0.670 499@0.683 499@0.683 499@0.683
ongoing-cap4          400/150/150/150          539  0.643   -92.6  -0.172    2/8  0.54    0.502  |               587@0.625 539@0.643 539@0.643 539@0.643
lean-cap4             40/150/150/150           498  0.685   -73.6  -0.148    2/8  0.46    0.478  |               520@0.670 498@0.685 498@0.685 498@0.685
```

## Pooled over windows A + B + C + D

```
config                   exec      PF      net  net/ord   vs raw  plans+  DDmax% PFstress                   PF/window
(unfiltered tape)       56269   0.637  -9264.4   -0.165
scalar                   1139   0.435   -370.1   -0.325   -0.160    2/32    0.60    0.269   A:0.460(385) B:0.418(376) C:0.413(193) D:0.441(185)
ongoing                  2566   0.589   -541.5   -0.211   -0.046    4/32    1.23    0.481   A:0.614(792) B:0.545(878) C:0.552(352) D:0.657(544)
base-last-main           2656   0.571   -591.4   -0.223   -0.058    3/32    1.25    0.488   A:0.575(797) B:0.546(926) C:0.518(372) D:0.650(561)
lean                     2389   0.574   -529.4   -0.222   -0.057    3/32    1.21    0.460   A:0.590(720) B:0.528(839) C:0.517(332) D:0.685(498)
compact                  2031   0.594   -422.5   -0.208   -0.043    4/32    0.93    0.487   A:0.612(629) B:0.586(700) C:0.521(271) D:0.631(431)
ongoing-cap2             2524   0.581   -545.9   -0.216   -0.052    4/32    1.22    0.485   A:0.610(790) B:0.532(852) C:0.550(347) D:0.646(535)
lean-cap2                2388   0.574   -529.1   -0.222   -0.057    3/32    1.21    0.462   A:0.590(720) B:0.529(837) C:0.517(332) D:0.683(499)
ongoing-cap4             2547   0.584   -545.8   -0.214   -0.050    4/32    1.23    0.485   A:0.613(791) B:0.539(870) C:0.550(347) D:0.643(539)
lean-cap4                2389   0.574   -529.4   -0.222   -0.057    3/32    1.21    0.460   A:0.590(720) B:0.528(839) C:0.517(332) D:0.685(498)
```

Per-stage PF of the trades each stage admits (pooled), with how many lanes were evaluated and carried:

```
config                     Base n@PF     Main n@PF     Real n@PF     Exec n@PF   evaluated per opportunity (Base/Main/Real/Exec)   passed/carried per opportunity
scalar                    1139@0.435    1139@0.435    1139@0.435    1139@0.435   1.0/0.0/0.0/0.0                         0.0/0.0/0.0/0.0 / 0.0/0.0/0.0/0.0
ongoing                   2791@0.584    2566@0.589    2566@0.589    2566@0.589   400.0/12.6/90.5/1087.9                  0.3/1.8/21.8/340.6 / 0.3/1.8/21.8/340.6
base-last-main            2842@0.567    2656@0.571    2656@0.571    2656@0.571   200.0/8.5/73.9/1011.3                   0.2/1.5/20.2/339.9 / 0.2/1.5/20.2/339.9
lean                      2497@0.578    2389@0.574    2389@0.574    2389@0.574   40.0/3.8/28.7/342.0                     0.1/0.6/6.8/105.7 / 0.1/0.6/6.8/105.7
compact                   2198@0.598    2031@0.594    2031@0.594    2031@0.594   32.0/2.8/21.7/266.5                     0.1/0.4/5.3/84.4 / 0.1/0.4/5.3/84.4
ongoing-cap2              2791@0.584    2524@0.581    2524@0.581    2524@0.581   400.0/3.4/5.9/11.6                      0.3/0.5/0.9/1.8 / 0.1/0.1/0.2/0.5
lean-cap2                 2497@0.578    2388@0.574    2388@0.574    2388@0.574   40.0/2.6/4.8/9.3                        0.1/0.4/0.8/1.5 / 0.1/0.1/0.2/0.4
ongoing-cap4              2791@0.584    2547@0.584    2547@0.584    2547@0.584   400.0/5.6/17.7/66.2                     0.3/0.8/3.0/11.7 / 0.1/0.4/1.3/5.1
lean-cap4                 2497@0.578    2389@0.574    2389@0.574    2389@0.574   40.0/3.4/11.4/42.5                      0.1/0.5/1.9/7.7 / 0.1/0.2/0.9/3.3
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

- **base-last-main**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.571 vs 0.589, 2656 vs 2566 orders, net -591.4 vs -541.5; wins 1/4)
  - efficiency: no - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, FAIL E6 work 81%, pass E7 net
- **lean**: keep incumbent - FAIL PF +0.03, pass net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.574 vs 0.589, 2389 vs 2566 orders, net -529.4 vs -541.5; wins 1/4)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 26%, pass E7 net
- **compact**: keep incumbent - FAIL PF +0.03, pass net >=, FAIL orders >= 80%, pass stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.594 vs 0.589, 2031 vs 2566 orders, net -422.5 vs -541.5; wins 1/4)
  - efficiency: no - pass E1 PF, pass E2 net/order, FAIL E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 20%, pass E7 net
- **ongoing-cap2**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.581 vs 0.589, 2524 vs 2566 orders, net -545.9 vs -541.5; wins 0/4)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 26%, pass E7 net
- **lean-cap2**: keep incumbent - FAIL PF +0.03, pass net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.574 vs 0.589, 2388 vs 2566 orders, net -529.1 vs -541.5; wins 1/4)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 4%, pass E7 net
- **ongoing-cap4**: keep incumbent - FAIL PF +0.03, FAIL net >=, pass orders >= 80%, pass stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.584 vs 0.589, 2547 vs 2566 orders, net -545.8 vs -541.5; wins 0/4)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 31%, pass E7 net
- **lean-cap4**: keep incumbent - FAIL PF +0.03, pass net >=, pass orders >= 80%, FAIL stress PF >=, FAIL PF wins >= 3/4, FAIL holdout PF >=, pass Base lanes <= 1.25x, pass drawdown (PF 0.574 vs 0.589, 2389 vs 2566 orders, net -529.4 vs -541.5; wins 1/4)
  - efficiency: NOT WORSE AND CHEAPER - pass E1 PF, pass E2 net/order, pass E3 orders, pass E4 stress PF, pass E5 windows 4/4, pass E6 work 6%, pass E7 net

## Lane types that qualified at least once (of those evaluated), pooled

```
config                          Base          Main          Real          Exec
scalar                           1/1           1/1           1/1           1/1
ongoing                      288/400       116/150       116/150       116/150
base-last-main               150/200       117/150       117/150       117/150
lean                           34/40       116/150       116/150       116/150
compact                        32/32         65/75         65/75         65/75
ongoing-cap2                 288/400       107/150       107/150       107/150
lean-cap2                      34/40       114/150       114/150       114/150
ongoing-cap4                 288/400       108/150       108/150       108/150
lean-cap4                      34/40       114/150       114/150       114/150
```

## Absolute standing

Best pooled PF among configurations with at least 30 orders: compact 0.594 on 2031 orders, net -422.5 USD; the unfiltered tape is 0.637.
No configuration has at least 30 orders, PF >= 1.10 and positive net in every window.
