# Contributing

`kz_replay.proto` is a copy of cs2kz-metamod's `protobuf/kz_replay.proto`.

```sh
npm test
```

The database mode test needs a scratch MySQL database, whose plugin tables it drops:

```sh
docker run -d --rm --name replay-store-mysql -e MYSQL_ROOT_PASSWORD=test -e MYSQL_DATABASE=cs2kz -p 127.0.0.1:33061:3306 mysql:8.4
CS2KZ_TEST_DATABASE_URL=mysql://root:test@127.0.0.1:33061/cs2kz npm test
```
