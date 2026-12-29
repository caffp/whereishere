/**
 * Realistic sample route dataset demonstrating common route-planner
 * geocode malformation & drift patterns (rooftop match, access offset,
 * 2-decimal truncation, ZIP centroid fallback, longitude-only corruption,
 * swapped lat/lng, missing longitude sign, and DMS-as-decimal error).
 */

export const SAMPLE_ROUTE_CSV = [
  'stop_id,route_name,stop_label,address,route_lat,route_lng,ref_here_lat,ref_here_lng',
  'RT-101,Chicago Loop AM,Willis Tower Dock,"233 S Wacker Dr, Chicago, IL 60606",41.878876,-87.635915,41.878876,-87.635915',
  'RT-102,Chicago Loop AM,Merchandise Mart West,"222 W Merchandise Mart Plaza, Chicago, IL 60654",41.88,-87.63,41.88846,-87.63544',
  'RT-103,Chicago Loop AM,Navy Pier Receiving,"600 E Grand Ave, Chicago, IL 60611",41.89171,-87.65842,41.89171,-87.60842',
  'RT-104,Chicago Loop AM,Union Station Freight,"225 S Canal St, Chicago, IL 60606",41.87866,-87.63961,41.87869,-87.64033',
  'RT-105,Chicago North PM,Wrigley Field Gate,"1060 W Addison St, Chicago, IL 60613",41.94844,-87.65533,41.94844,-87.65533',
  'RT-106,Chicago North PM,Lincoln Park Depot,"2001 N Clark St, Chicago, IL 60614",41.9225,-87.6528,41.91862,-87.63612',
  'RT-107,Chicago North PM,O\'Hare Cargo Annex,"10000 W Balmoral Ave, Chicago, IL 60666",41.5844,-87.5417,41.97416,-87.90732',
  'RT-108,Chicago South PM,McCormick Place South,"2301 S Martin Luther King Dr, Chicago, IL 60616",-87.61698,41.85119,41.85119,-87.61698',
  'RT-109,Chicago South PM,Museum of Science Dock,"5700 S DuSable Lake Shore Dr, Chicago, IL 60637",41.79058,-87.58307,41.79061,-87.58301',
  'RT-110,Chicago South PM,Midway Freight Terminal,"5700 S Cicero Ave, Chicago, IL 60638",41.7868,87.7522,41.78678,-87.75219'
].join('\n');

export const QUICK_CHECKER_EXAMPLES = [
  {
    name: '2-Decimal Truncation (~0.65 mi drift)',
    pasted: '41.88, -87.63',
    address: '222 W Merchandise Mart Plaza, Chicago, IL 60654',
    refPasted: '41.88846, -87.63544'
  },
  {
    name: 'Longitude Digit Shift (~2.57 mi drift)',
    pasted: '41.89171, -87.65842',
    address: '600 E Grand Ave, Chicago, IL 60611',
    refPasted: '41.89171, -87.60842'
  },
  {
    name: 'Google Maps URL Grab',
    pasted: 'https://www.google.com/maps/@41.878876,-87.635915,17z',
    address: '233 S Wacker Dr, Chicago, IL 60606',
    refPasted: '41.878876, -87.635915'
  },
  {
    name: 'DMS Coordinate String',
    pasted: `41°52'43.9"N 87°38'09.3"W`,
    address: '233 S Wacker Dr, Chicago, IL 60606',
    refPasted: '41.878876, -87.635915'
  }
];
