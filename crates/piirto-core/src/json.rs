//! Serde normally also accepts positional arrays for structs and tagged enums.
//! Require maps at the JSON boundary without losing duplicate-field errors.

use serde::{Deserialize, Deserializer, de};
use std::{fmt, marker::PhantomData};

#[derive(Deserialize)]
#[serde(bound(deserialize = "T: Deserialize<'de>"))]
pub(crate) struct Named<T>(#[serde(deserialize_with = "named")] pub T);

pub(crate) fn named<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<T, D::Error> {
    struct MapVisitor<T>(PhantomData<T>);

    impl<'de, T: Deserialize<'de>> de::Visitor<'de> for MapVisitor<T> {
        type Value = T;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a JSON object with named fields")
        }

        fn visit_map<A: de::MapAccess<'de>>(self, map: A) -> Result<T, A::Error> {
            T::deserialize(de::value::MapAccessDeserializer::new(map))
        }
    }

    deserializer.deserialize_map(MapVisitor(PhantomData))
}

pub(crate) fn named_list<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<T>, D::Error> {
    let items = Vec::<Named<T>>::deserialize(deserializer)?;
    Ok(items.into_iter().map(|item| item.0).collect())
}
